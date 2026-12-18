package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func registerAndLoginTestUser(t *testing.T) string {
	t.Helper()
	initTestAuthDB(t)
	password := randomTestPassword(t)
	regBody, _ := json.Marshal(map[string]string{
		"email":    "account-user@fly-fix.test",
		"password": password,
	})
	regReq := httptest.NewRequest(http.MethodPost, "/api/auth/register", bytes.NewReader(regBody))
	regRec := httptest.NewRecorder()
	handleAuthRegister(regRec, regReq)
	if regRec.Code != http.StatusCreated {
		t.Fatalf("register status %d body %s", regRec.Code, regRec.Body.String())
	}
	var regResp struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(regRec.Body.Bytes(), &regResp); err != nil {
		t.Fatal(err)
	}
	if regResp.Token == "" {
		t.Fatal("expected token from register")
	}
	return regResp.Token
}

func TestAccountProfileAndSearchDefaults(t *testing.T) {
	token := registerAndLoginTestUser(t)

	getReq := httptest.NewRequest(http.MethodGet, "/api/account/profile", nil)
	getReq.Header.Set("Authorization", "Bearer "+token)
	getRec := httptest.NewRecorder()
	handleAccountProfile(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("get profile status %d body %s", getRec.Code, getRec.Body.String())
	}

	patchBody, _ := json.Marshal(map[string]string{
		"displayName": "Ron Test",
		"homeAirport": "tlv",
	})
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/account/profile", bytes.NewReader(patchBody))
	patchReq.Header.Set("Authorization", "Bearer "+token)
	patchRec := httptest.NewRecorder()
	handleAccountProfile(patchRec, patchReq)
	if patchRec.Code != http.StatusOK {
		t.Fatalf("patch profile status %d body %s", patchRec.Code, patchRec.Body.String())
	}
	var profile accountProfile
	if err := json.Unmarshal(patchRec.Body.Bytes(), &profile); err != nil {
		t.Fatal(err)
	}
	if profile.DisplayName != "Ron Test" || profile.HomeAirport != "TLV" {
		t.Fatalf("unexpected profile %#v", profile)
	}

	putBody, _ := json.Marshal(map[string]any{
		"adults":     2,
		"children":   1,
		"infants":    0,
		"cabinClass": "business",
		"filters":    map[string]any{"maxStops": 1, "airlines": []string{"LY"}},
	})
	putReq := httptest.NewRequest(http.MethodPut, "/api/account/search-defaults", bytes.NewReader(putBody))
	putReq.Header.Set("Authorization", "Bearer "+token)
	putRec := httptest.NewRecorder()
	handleAccountSearchDefaults(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("put defaults status %d body %s", putRec.Code, putRec.Body.String())
	}

	getDefReq := httptest.NewRequest(http.MethodGet, "/api/account/search-defaults", nil)
	getDefReq.Header.Set("Authorization", "Bearer "+token)
	getDefRec := httptest.NewRecorder()
	handleAccountSearchDefaults(getDefRec, getDefReq)
	if getDefRec.Code != http.StatusOK {
		t.Fatalf("get defaults status %d body %s", getDefRec.Code, getDefRec.Body.String())
	}
	var defaults accountSearchDefaults
	if err := json.Unmarshal(getDefRec.Body.Bytes(), &defaults); err != nil {
		t.Fatal(err)
	}
	if defaults.Adults != 2 || defaults.Children != 1 || defaults.CabinClass != "BUSINESS" {
		t.Fatalf("unexpected defaults %#v", defaults)
	}
}

func TestAccountSavedFlightsCRUD(t *testing.T) {
	token := registerAndLoginTestUser(t)

	saveBody, _ := json.Marshal(map[string]any{
		"fingerprint":   "fp-test-1",
		"origin":        "TLV",
		"destination":   "PRG",
		"departureDate": "2026-04-10",
		"returnDate":    "2026-04-17",
		"summary":       "TLV → PRG",
		"snapshot": map[string]any{
			"id":              "opt-1",
			"durationMinutes": 240,
			"price":           map[string]any{"amount": 199.0, "currency": "USD"},
			"legs":            []any{},
		},
	})
	saveReq := httptest.NewRequest(http.MethodPost, "/api/account/saved-flights", bytes.NewReader(saveBody))
	saveReq.Header.Set("Authorization", "Bearer "+token)
	saveRec := httptest.NewRecorder()
	handleAccountSavedFlights(saveRec, saveReq)
	if saveRec.Code != http.StatusCreated {
		t.Fatalf("save status %d body %s", saveRec.Code, saveRec.Body.String())
	}

	listReq := httptest.NewRequest(http.MethodGet, "/api/account/saved-flights", nil)
	listReq.Header.Set("Authorization", "Bearer "+token)
	listRec := httptest.NewRecorder()
	handleAccountSavedFlights(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list status %d body %s", listRec.Code, listRec.Body.String())
	}
	var list struct {
		Flights []savedFlightRecord `json:"flights"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Flights) != 1 || list.Flights[0].Fingerprint != "fp-test-1" {
		t.Fatalf("unexpected list %#v", list.Flights)
	}

	delReq := httptest.NewRequest(http.MethodDelete, "/api/account/saved-flights?fingerprint=fp-test-1", nil)
	delReq.Header.Set("Authorization", "Bearer "+token)
	delRec := httptest.NewRecorder()
	handleAccountSavedFlights(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete status %d body %s", delRec.Code, delRec.Body.String())
	}

	listReq2 := httptest.NewRequest(http.MethodGet, "/api/account/saved-flights", nil)
	listReq2.Header.Set("Authorization", "Bearer "+token)
	listRec2 := httptest.NewRecorder()
	handleAccountSavedFlights(listRec2, listReq2)
	if err := json.Unmarshal(listRec2.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Flights) != 0 {
		t.Fatalf("expected empty list after delete, got %#v", list.Flights)
	}
}

func TestAccountEndpointsRequireAuth(t *testing.T) {
	initTestAuthDB(t)
	req := httptest.NewRequest(http.MethodGet, "/api/account/profile", nil)
	rec := httptest.NewRecorder()
	handleAccountProfile(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}
