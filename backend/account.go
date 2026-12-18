package main

import (
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var iataCodeRe = regexp.MustCompile(`^[A-Za-z]{3}$`)

type accountProfile struct {
	Email        string  `json:"email"`
	DisplayName  string  `json:"displayName"`
	HomeAirport  string  `json:"homeAirport"`
	Role         string  `json:"role"`
}

type accountSearchDefaults struct {
	Adults    int             `json:"adults"`
	Children  int             `json:"children"`
	Infants   int             `json:"infants"`
	CabinClass string         `json:"cabinClass"`
	Filters   json.RawMessage `json:"filters,omitempty"`
}

type savedFlightRecord struct {
	ID            int64           `json:"id"`
	Fingerprint   string          `json:"fingerprint"`
	Origin        string          `json:"origin,omitempty"`
	Destination   string          `json:"destination,omitempty"`
	DepartureDate string          `json:"departureDate,omitempty"`
	ReturnDate    string          `json:"returnDate,omitempty"`
	PriceAmount   *float64        `json:"priceAmount,omitempty"`
	PriceCurrency string          `json:"priceCurrency,omitempty"`
	Summary       string          `json:"summary,omitempty"`
	Snapshot      json.RawMessage `json:"snapshot"`
	CreatedAt     int64           `json:"createdAt"`
}

func initAccountStore() {
	if sessionDB == nil {
		return
	}
	ensureUsersProfileColumns()
	if _, err := sessionDB.Exec(`CREATE TABLE IF NOT EXISTS user_search_defaults (
		user_id     INTEGER PRIMARY KEY,
		adults      INTEGER NOT NULL DEFAULT 1,
		children    INTEGER NOT NULL DEFAULT 0,
		infants     INTEGER NOT NULL DEFAULT 0,
		cabin_class TEXT NOT NULL DEFAULT 'ECONOMY',
		filters_json TEXT NOT NULL DEFAULT '{}',
		updated_at  INTEGER NOT NULL,
		FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
	)`); err != nil {
		log.Printf("[ACCOUNT] create user_search_defaults failed: %v", err)
	}
	if _, err := sessionDB.Exec(`CREATE TABLE IF NOT EXISTS saved_flights (
		id             INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id        INTEGER NOT NULL,
		fingerprint    TEXT NOT NULL,
		origin         TEXT,
		destination    TEXT,
		departure_date TEXT,
		return_date    TEXT,
		price_amount   REAL,
		price_currency TEXT,
		summary        TEXT,
		snapshot_json  TEXT NOT NULL,
		created_at     INTEGER NOT NULL,
		UNIQUE(user_id, fingerprint),
		FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
	)`); err != nil {
		log.Printf("[ACCOUNT] create saved_flights failed: %v", err)
	}
	if _, err := sessionDB.Exec(`CREATE INDEX IF NOT EXISTS idx_saved_flights_user_id ON saved_flights (user_id)`); err != nil {
		log.Printf("[ACCOUNT] create saved_flights index failed: %v", err)
	}
}

func ensureUsersProfileColumns() {
	addColumnIfMissing("users", "display_name", "TEXT NOT NULL DEFAULT ''")
	addColumnIfMissing("users", "home_airport", "TEXT NOT NULL DEFAULT ''")
}

func addColumnIfMissing(table, column, decl string) {
	if sessionDB == nil {
		return
	}
	var n int
	err := sessionDB.QueryRow(
		`SELECT COUNT(*) FROM pragma_table_info(?) WHERE name = ?`, table, column,
	).Scan(&n)
	if err != nil {
		// Older SQLite without table-valued pragma — try ALTER and ignore duplicate.
		if _, alterErr := sessionDB.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + column + ` ` + decl); alterErr != nil {
			if !strings.Contains(strings.ToLower(alterErr.Error()), "duplicate column") {
				log.Printf("[ACCOUNT] add column %s.%s failed: %v", table, column, alterErr)
			}
		}
		return
	}
	if n > 0 {
		return
	}
	if _, err := sessionDB.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + column + ` ` + decl); err != nil {
		log.Printf("[ACCOUNT] add column %s.%s failed: %v", table, column, err)
	}
}

func requireSignedInUser(w http.ResponseWriter, r *http.Request) (authUser, bool) {
	if sessionDB == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "authentication is not available"})
		return authUser{}, false
	}
	u, ok := userFromRequest(r)
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
		return authUser{}, false
	}
	return u, true
}

func normalizeHomeAirport(raw string) (string, bool) {
	code := strings.ToUpper(strings.TrimSpace(raw))
	if code == "" {
		return "", true
	}
	if !iataCodeRe.MatchString(code) {
		return "", false
	}
	return code, true
}

func normalizeCabinClass(raw string) string {
	c := strings.ToUpper(strings.TrimSpace(raw))
	switch c {
	case "ECONOMY", "PREMIUM_ECONOMY", "BUSINESS", "FIRST":
		return c
	default:
		return "ECONOMY"
	}
}

func clampPassengers(adults, children, infants int) (int, int, int) {
	if adults < 1 {
		adults = 1
	}
	if adults > 9 {
		adults = 9
	}
	if children < 0 {
		children = 0
	}
	if children > 8 {
		children = 8
	}
	if infants < 0 {
		infants = 0
	}
	if infants > adults {
		infants = adults
	}
	if infants > 4 {
		infants = 4
	}
	return adults, children, infants
}

func loadAccountProfile(u authUser) (accountProfile, error) {
	p := accountProfile{
		Email: u.Email,
		Role:  u.Role,
	}
	var displayName, homeAirport sql.NullString
	err := sessionDB.QueryRow(
		`SELECT display_name, home_airport FROM users WHERE id = ?`, u.ID,
	).Scan(&displayName, &homeAirport)
	if err != nil {
		return p, err
	}
	if displayName.Valid {
		p.DisplayName = displayName.String
	}
	if homeAirport.Valid {
		p.HomeAirport = homeAirport.String
	}
	return p, nil
}

func handleAccountProfile(w http.ResponseWriter, r *http.Request) {
	u, ok := requireSignedInUser(w, r)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		p, err := loadAccountProfile(u)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not load profile"})
			return
		}
		writeJSON(w, http.StatusOK, p)
	case http.MethodPatch:
		var body struct {
			DisplayName *string `json:"displayName"`
			HomeAirport *string `json:"homeAirport"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		p, err := loadAccountProfile(u)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not load profile"})
			return
		}
		displayName := p.DisplayName
		homeAirport := p.HomeAirport
		if body.DisplayName != nil {
			displayName = strings.TrimSpace(*body.DisplayName)
			if len(displayName) > 80 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "display name too long"})
				return
			}
		}
		if body.HomeAirport != nil {
			code, valid := normalizeHomeAirport(*body.HomeAirport)
			if !valid {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "home airport must be a 3-letter IATA code"})
				return
			}
			homeAirport = code
		}
		now := time.Now().Unix()
		if _, err := sessionDB.Exec(
			`UPDATE users SET display_name = ?, home_airport = ?, updated_at = ? WHERE id = ?`,
			displayName, homeAirport, now, u.ID,
		); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not update profile"})
			return
		}
		p.DisplayName = displayName
		p.HomeAirport = homeAirport
		writeJSON(w, http.StatusOK, p)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func defaultSearchDefaults() accountSearchDefaults {
	return accountSearchDefaults{
		Adults:     1,
		Children:   0,
		Infants:    0,
		CabinClass: "ECONOMY",
		Filters:    json.RawMessage(`{}`),
	}
}

func loadSearchDefaults(userID int64) accountSearchDefaults {
	d := defaultSearchDefaults()
	var filters string
	err := sessionDB.QueryRow(
		`SELECT adults, children, infants, cabin_class, filters_json FROM user_search_defaults WHERE user_id = ?`,
		userID,
	).Scan(&d.Adults, &d.Children, &d.Infants, &d.CabinClass, &filters)
	if err == sql.ErrNoRows {
		return d
	}
	if err != nil {
		log.Printf("[ACCOUNT] load search defaults: %v", err)
		return d
	}
	d.Adults, d.Children, d.Infants = clampPassengers(d.Adults, d.Children, d.Infants)
	d.CabinClass = normalizeCabinClass(d.CabinClass)
	if strings.TrimSpace(filters) == "" {
		d.Filters = json.RawMessage(`{}`)
	} else {
		d.Filters = json.RawMessage(filters)
	}
	return d
}

func handleAccountSearchDefaults(w http.ResponseWriter, r *http.Request) {
	u, ok := requireSignedInUser(w, r)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, loadSearchDefaults(u.ID))
	case http.MethodPut:
		var body accountSearchDefaults
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		adults, children, infants := clampPassengers(body.Adults, body.Children, body.Infants)
		cabin := normalizeCabinClass(body.CabinClass)
		filters := body.Filters
		if len(filters) == 0 || !json.Valid(filters) {
			filters = json.RawMessage(`{}`)
		}
		now := time.Now().Unix()
		_, err := sessionDB.Exec(
			`INSERT INTO user_search_defaults (user_id, adults, children, infants, cabin_class, filters_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(user_id) DO UPDATE SET
			   adults = excluded.adults,
			   children = excluded.children,
			   infants = excluded.infants,
			   cabin_class = excluded.cabin_class,
			   filters_json = excluded.filters_json,
			   updated_at = excluded.updated_at`,
			u.ID, adults, children, infants, cabin, string(filters), now,
		)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not save search defaults"})
			return
		}
		writeJSON(w, http.StatusOK, accountSearchDefaults{
			Adults:     adults,
			Children:   children,
			Infants:    infants,
			CabinClass: cabin,
			Filters:    filters,
		})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func savedFlightFingerprint(body map[string]any) string {
	for _, key := range []string{"fingerprint", "canonicalFingerprint", "itineraryFingerprint", "id"} {
		if v, ok := body[key]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	if snap, ok := body["snapshot"].(map[string]any); ok {
		for _, key := range []string{"canonicalFingerprint", "itineraryFingerprint", "id"} {
			if v, ok := snap[key]; ok {
				if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
					return strings.TrimSpace(s)
				}
			}
		}
	}
	return ""
}

func handleAccountSavedFlights(w http.ResponseWriter, r *http.Request) {
	u, ok := requireSignedInUser(w, r)
	if !ok {
		return
	}
	switch r.Method {
	case http.MethodGet:
		rows, err := sessionDB.Query(
			`SELECT id, fingerprint, origin, destination, departure_date, return_date,
			        price_amount, price_currency, summary, snapshot_json, created_at
			 FROM saved_flights WHERE user_id = ? ORDER BY created_at DESC`,
			u.ID,
		)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not list saved flights"})
			return
		}
		defer rows.Close()
		out := make([]savedFlightRecord, 0)
		for rows.Next() {
			var rec savedFlightRecord
			var origin, dest, dep, ret, cur, summary sql.NullString
			var price sql.NullFloat64
			var snap string
			if err := rows.Scan(
				&rec.ID, &rec.Fingerprint, &origin, &dest, &dep, &ret,
				&price, &cur, &summary, &snap, &rec.CreatedAt,
			); err != nil {
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not list saved flights"})
				return
			}
			rec.Origin = origin.String
			rec.Destination = dest.String
			rec.DepartureDate = dep.String
			rec.ReturnDate = ret.String
			rec.PriceCurrency = cur.String
			rec.Summary = summary.String
			if price.Valid {
				v := price.Float64
				rec.PriceAmount = &v
			}
			rec.Snapshot = json.RawMessage(snap)
			out = append(out, rec)
		}
		writeJSON(w, http.StatusOK, map[string]any{"flights": out})
	case http.MethodPost:
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		fp := savedFlightFingerprint(body)
		if fp == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "fingerprint or flight id is required"})
			return
		}
		snapshotRaw, _ := json.Marshal(body["snapshot"])
		if body["snapshot"] == nil {
			// Allow posting the flight option itself as the body.
			clone := map[string]any{}
			for k, v := range body {
				if k == "origin" || k == "destination" || k == "departureDate" || k == "returnDate" || k == "summary" || k == "fingerprint" {
					continue
				}
				clone[k] = v
			}
			snapshotRaw, _ = json.Marshal(clone)
			if fp == "" {
				fp = savedFlightFingerprint(clone)
			}
		}
		if len(snapshotRaw) == 0 || string(snapshotRaw) == "null" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "snapshot is required"})
			return
		}
		origin, _ := body["origin"].(string)
		destination, _ := body["destination"].(string)
		departureDate, _ := body["departureDate"].(string)
		returnDate, _ := body["returnDate"].(string)
		summary, _ := body["summary"].(string)
		priceCurrency, _ := body["priceCurrency"].(string)
		var priceAmount any
		switch v := body["priceAmount"].(type) {
		case float64:
			priceAmount = v
		case int:
			priceAmount = float64(v)
		default:
			priceAmount = nil
		}
		// Prefer nested snapshot price when top-level omitted.
		if priceAmount == nil {
			var snap map[string]any
			if json.Unmarshal(snapshotRaw, &snap) == nil {
				if price, ok := snap["price"].(map[string]any); ok {
					if amt, ok := price["amount"].(float64); ok {
						priceAmount = amt
					}
					if cur, ok := price["currency"].(string); ok && priceCurrency == "" {
						priceCurrency = cur
					}
				}
			}
		}
		now := time.Now().Unix()
		res, err := sessionDB.Exec(
			`INSERT INTO saved_flights (
				user_id, fingerprint, origin, destination, departure_date, return_date,
				price_amount, price_currency, summary, snapshot_json, created_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(user_id, fingerprint) DO UPDATE SET
			   origin = excluded.origin,
			   destination = excluded.destination,
			   departure_date = excluded.departure_date,
			   return_date = excluded.return_date,
			   price_amount = excluded.price_amount,
			   price_currency = excluded.price_currency,
			   summary = excluded.summary,
			   snapshot_json = excluded.snapshot_json`,
			u.ID, fp, strings.TrimSpace(origin), strings.TrimSpace(destination),
			strings.TrimSpace(departureDate), strings.TrimSpace(returnDate),
			priceAmount, strings.TrimSpace(priceCurrency), strings.TrimSpace(summary),
			string(snapshotRaw), now,
		)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not save flight"})
			return
		}
		id, _ := res.LastInsertId()
		if id == 0 {
			_ = sessionDB.QueryRow(
				`SELECT id FROM saved_flights WHERE user_id = ? AND fingerprint = ?`, u.ID, fp,
			).Scan(&id)
		}
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "id": id, "fingerprint": fp})
	case http.MethodDelete:
		idStr := strings.TrimSpace(r.URL.Query().Get("id"))
		fp := strings.TrimSpace(r.URL.Query().Get("fingerprint"))
		if idStr == "" && fp == "" {
			var body struct {
				ID          int64  `json:"id"`
				Fingerprint string `json:"fingerprint"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.ID > 0 {
				idStr = strconv.FormatInt(body.ID, 10)
			}
			fp = strings.TrimSpace(body.Fingerprint)
		}
		var res sql.Result
		var err error
		if idStr != "" {
			id, parseErr := strconv.ParseInt(idStr, 10, 64)
			if parseErr != nil || id <= 0 {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid id"})
				return
			}
			res, err = sessionDB.Exec(`DELETE FROM saved_flights WHERE user_id = ? AND id = ?`, u.ID, id)
		} else if fp != "" {
			res, err = sessionDB.Exec(`DELETE FROM saved_flights WHERE user_id = ? AND fingerprint = ?`, u.ID, fp)
		} else {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "id or fingerprint is required"})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "could not delete saved flight"})
			return
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "saved flight not found"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}
