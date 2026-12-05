package remoteserver

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/flexdinesh/diffx/internal/authhttp"
	"github.com/flexdinesh/diffx/internal/identityservice"
	"github.com/flexdinesh/diffx/internal/pgstore"
	"github.com/flexdinesh/diffx/internal/testsupport"
)

var adminSettings = Settings{PublicURL: "https://diffx.example.com/"}

func decodeJSON[T any](t *testing.T, w *httptest.ResponseRecorder) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(w.Body.Bytes(), &value); err != nil {
		t.Fatalf("decode %s: %v", w.Body.String(), err)
	}
	return value
}

// adminAccountID finds a fixture account named name@example.com.
func adminAccountID(t *testing.T, handler http.Handler, cookie *http.Cookie, name string) string {
	t.Helper()
	w := identityRequest(handler, "GET", "/api/v2/admin/accounts", "", cookie, "", "")
	if w.Code != 200 {
		t.Fatalf("accounts: %d %s", w.Code, w.Body.String())
	}
	for _, account := range decodeJSON[struct{ Accounts []adminAccountJSON }](t, w).Accounts {
		if account.Email == name+"@example.com" {
			return account.ID
		}
	}
	t.Fatalf("no account %s", name)
	return ""
}

func bootstrapUser(t *testing.T, handler http.Handler, cookie *http.Cookie) *accountJSON {
	t.Helper()
	return decodeJSON[bootstrapJSON](t, identityRequest(handler, "GET", "/api/v2/bootstrap", "", cookie, "", "")).User
}

func TestAdminRoutesExistOnlyForAdminSessions(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	testsupport.RemotePasswordAccount(t, store, "member@example.com", testPassword)
	root, rootCSRF := loginIdentity(t, handler, "root")
	member, memberCSRF := loginIdentity(t, handler, "member")
	rootID := adminAccountID(t, handler, root, "root")
	token, err := identityservice.New(store).CreateToken(t.Context(), rootID, "admin api", identityservice.PurposeAPI, time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	routes := []struct{ method, path, body string }{
		{"GET", "/api/v2/admin/accounts", ""},
		{"POST", "/api/v2/admin/accounts/" + rootID + "/disable", ""},
		{"PUT", "/api/v2/admin/accounts/" + rootID + "/admin", `{"admin":true}`},
		{"POST", "/api/v2/admin/accounts/" + rootID + "/password-reset", ""},
		{"DELETE", "/api/v2/admin/accounts/" + rootID, ""},
		{"GET", "/api/v2/admin/invites", ""},
		{"POST", "/api/v2/admin/invites", `{"email":"new@example.com"}`},
		{"DELETE", "/api/v2/admin/invites/missing", ""},
		{"GET", "/api/v2/admin/settings", ""},
		{"PUT", "/api/v2/admin/settings", `{"signup":false,"passwordSignup":false,"publicPullRequests":false,"publicRetentionDays":1,"historyRetentionDays":30}`},
		{"GET", "/api/v2/admin", ""},
		{"GET", "/api/v2/admin/missing", ""},
	}
	stale := &http.Cookie{Name: authhttp.SessionCookie, Value: strings.Repeat("x", 43)}
	callers := []struct {
		name         string
		cookie       *http.Cookie
		csrf, bearer string
	}{
		{"anonymous", nil, "", ""},
		{"member session", member, memberCSRF, ""},
		{"expired session", stale, "", ""},
		{"admin API token", nil, "", "Bearer " + token.Secret},
		{"invalid bearer", nil, "", "Bearer wrong"},
		{"OAuth bearer", nil, "", "Bearer diffx_at_" + strings.Repeat("x", 43)},
		{"admin session with bearer", root, rootCSRF, "Bearer " + token.Secret},
	}
	// Every other caller gets the app's own answer for an API route it lacks.
	unknown := identityRequest(handler, "GET", "/api/v2/nonexistent", "", member, "", "")
	if unknown.Code != 404 {
		t.Fatalf("unknown route: %d %s", unknown.Code, unknown.Body.String())
	}
	for _, caller := range callers {
		for _, route := range routes {
			w := identityRequest(handler, route.method, route.path, route.body, caller.cookie, caller.csrf, caller.bearer)
			if w.Code != 404 || w.Body.String() != unknown.Body.String() || w.Header().Get("Content-Type") != unknown.Header().Get("Content-Type") {
				t.Fatalf("%s %s %s: %d %s", caller.name, route.method, route.path, w.Code, w.Body.String())
			}
		}
	}
	// Admins' unsafe requests need the session's CSRF token.
	for _, route := range routes {
		if route.method == "GET" {
			continue
		}
		if w := identityRequest(handler, route.method, route.path, route.body, root, "", ""); w.Code != 403 || !strings.Contains(w.Body.String(), "CSRF") {
			t.Fatalf("admin without CSRF %s %s: %d %s", route.method, route.path, w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/api/v2/admin/accounts", "/api/v2/admin/invites", "/api/v2/admin/settings"} {
		if w := identityRequest(handler, "GET", path, "", root, "", ""); w.Code != 200 {
			t.Fatalf("admin %s: %d %s", path, w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/api/v2/admin", "/api/v2/admin/missing", "/api/v2/admin/accounts/" + rootID + "/unknown"} {
		if w := identityRequest(handler, "GET", path, "", root, "", ""); w.Code != 404 {
			t.Fatalf("admin unknown %s: %d", path, w.Code)
		}
	}
	if w := identityRequest(handler, "GET", "/api/v2/admin/accounts/"+rootID+"/disable", "", root, rootCSRF, ""); w.Code != 405 {
		t.Fatalf("wrong method: %d", w.Code)
	}

	// A promoted member administers at once; a demoted one loses the routes at its next request.
	if user := bootstrapUser(t, handler, member); user == nil || user.Admin {
		t.Fatalf("member bootstrap: %+v", user)
	}
	if user := bootstrapUser(t, handler, root); user == nil || !user.Admin {
		t.Fatalf("admin bootstrap: %+v", user)
	}
	memberID := adminAccountID(t, handler, root, "member")
	if w := identityRequest(handler, "PUT", "/api/v2/admin/accounts/"+memberID+"/admin", `{"admin":true}`, root, rootCSRF, ""); w.Code != 204 {
		t.Fatalf("promote: %d %s", w.Code, w.Body.String())
	}
	if w := identityRequest(handler, "GET", "/api/v2/admin/accounts", "", member, "", ""); w.Code != 200 {
		t.Fatalf("promoted session: %d", w.Code)
	}
	if user := bootstrapUser(t, handler, member); user == nil || !user.Admin {
		t.Fatalf("promoted bootstrap: %+v", user)
	}
	if w := identityRequest(handler, "PUT", "/api/v2/admin/accounts/"+memberID+"/admin", `{"admin":false}`, root, rootCSRF, ""); w.Code != 204 {
		t.Fatalf("demote: %d %s", w.Code, w.Body.String())
	}
	if w := identityRequest(handler, "GET", "/api/v2/admin/accounts", "", member, "", ""); w.Code != 404 {
		t.Fatalf("demoted session: %d", w.Code)
	}
	// The demoted account keeps using the app.
	if w := identityRequest(handler, "GET", "/api/v2/contexts", "", member, "", ""); w.Code != 200 {
		t.Fatalf("demoted member app: %d", w.Code)
	}
}

func TestAdminActionsOnAccounts(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	testsupport.RemotePasswordAccount(t, store, "member@example.com", testPassword)
	root, csrf := loginIdentity(t, handler, "root")
	member, _ := loginIdentity(t, handler, "member")
	rootID, memberID := adminAccountID(t, handler, root, "root"), adminAccountID(t, handler, root, "member")
	for _, path := range []string{"/disable", "/enable", "/admin", ""} {
		method, body := "POST", ""
		switch path {
		case "/admin":
			method, body = "PUT", `{"admin":false}`
		case "":
			method = "DELETE"
		}
		if w := identityRequest(handler, method, "/api/v2/admin/accounts/"+rootID+path, body, root, csrf, ""); w.Code != 403 {
			t.Fatalf("self %s: %d", path, w.Code)
		}
	}
	if w := identityRequest(handler, "PUT", "/api/v2/admin/accounts/"+memberID+"/admin", `{}`, root, csrf, ""); w.Code != 400 {
		t.Fatalf("missing role: %d", w.Code)
	}
	if w := identityRequest(handler, "POST", "/api/v2/admin/accounts/"+memberID+"/disable", "", root, csrf, ""); w.Code != 204 {
		t.Fatalf("disable: %d %s", w.Code, w.Body.String())
	}
	// Disabling revokes the account's sessions on this replica.
	if w := identityRequest(handler, "GET", "/api/v2/contexts", "", member, "", ""); w.Code != 401 {
		t.Fatalf("disabled session: %d", w.Code)
	}
	accounts := decodeJSON[struct{ Accounts []adminAccountJSON }](t, identityRequest(handler, "GET", "/api/v2/admin/accounts", "", root, "", ""))
	for _, account := range accounts.Accounts {
		if account.ID == memberID && (!account.Disabled || account.Admin || account.Method != identityservice.MethodPassword || account.CreatedAt <= 0) ||
			account.ID == rootID && (account.Disabled || !account.Admin) {
			t.Fatalf("accounts: %+v", accounts)
		}
	}
	if w := identityRequest(handler, "POST", "/api/v2/admin/accounts/"+memberID+"/enable", "", root, csrf, ""); w.Code != 204 {
		t.Fatalf("enable: %d", w.Code)
	}
	loginIdentity(t, handler, "member")
	if w := identityRequest(handler, "DELETE", "/api/v2/admin/accounts/"+memberID, "", root, csrf, ""); w.Code != 204 {
		t.Fatalf("delete: %d", w.Code)
	}
	if w := identityRequest(handler, "DELETE", "/api/v2/admin/accounts/"+memberID, "", root, csrf, ""); w.Code != 404 {
		t.Fatalf("delete again: %d", w.Code)
	}
}

func TestAdminPasswordResetLinksOpenTheApp(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	testsupport.RemoteAdmin(t, store, "deputy@example.com", testPassword)
	testsupport.RemotePasswordAccount(t, store, "member@example.com", testPassword)
	testsupport.RemoteAccount(t, store, "google")
	root, csrf := loginIdentity(t, handler, "root")
	reset := func(name string) (int, string) {
		w := identityRequest(handler, "POST", "/api/v2/admin/accounts/"+adminAccountID(t, handler, root, name)+"/password-reset", "", root, csrf, "")
		if w.Code != 201 {
			return w.Code, ""
		}
		link := decodeJSON[struct {
			URL       string
			ExpiresAt int64
		}](t, w)
		if remaining := time.Until(time.UnixMilli(link.ExpiresAt)); remaining < 23*time.Hour || remaining > identityservice.PasswordResetLifetime {
			t.Fatalf("expiry: %v", remaining)
		}
		return w.Code, link.URL
	}
	const prefix = "https://diffx.example.com/reset-password#t="
	if code, link := reset("member"); code != 201 || !strings.HasPrefix(link, prefix) {
		t.Fatalf("member link: %d %s", code, link)
	}
	if code, _ := reset("google"); code != 404 {
		t.Fatalf("google link: %d", code)
	}
	// Admins reset in the app too.
	deputy, _ := loginIdentity(t, handler, "deputy")
	code, link := reset("deputy")
	if code != 201 || !strings.HasPrefix(link, prefix) {
		t.Fatalf("admin link: %d %s", code, link)
	}
	secret := strings.TrimPrefix(link, prefix)
	if w := identityRequest(handler, "POST", "/api/v2/password-reset/lookup", `{"token":"`+secret+`"}`, nil, "", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "deputy@example.com") {
		t.Fatalf("lookup: %d %s", w.Code, w.Body.String())
	}
	if w := identityRequest(handler, "POST", "/api/v2/password-reset", `{"token":"`+secret+`","password":"replaced-password-000002"}`, nil, "", ""); w.Code != 204 {
		t.Fatalf("complete: %d %s", w.Code, w.Body.String())
	}
	if w := identityRequest(handler, "GET", "/api/v2/admin/accounts", "", deputy, "", ""); w.Code != 404 {
		t.Fatalf("admin session after reset: %d", w.Code)
	}
	w := identityRequest(handler, "POST", "/api/v2/auth/login", `{"email":"deputy@example.com","password":"replaced-password-000002"}`, nil, "", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"admin":true`) {
		t.Fatalf("admin login after reset: %d %s", w.Code, w.Body.String())
	}
}

func TestAdminLinksFollowTheBrowsedOriginWithoutPublicURL(t *testing.T) {
	store, handler := identityHandler(t, Settings{})
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	root, csrf := loginIdentity(t, handler, "root")
	r := httptest.NewRequest("POST", "/api/v2/admin/invites", strings.NewReader(`{"email":"new@example.com"}`))
	r.Host = "diffx.internal:7980"
	r.Header.Set("Origin", "https://diffx.internal:7980")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-CSRF-Token", csrf)
	r.AddCookie(root)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 201 || !strings.Contains(w.Body.String(), `"url":"https://diffx.internal:7980/invite#t=`) {
		t.Fatalf("invite without public URL: %d %s", w.Code, w.Body.String())
	}
}

func TestAdminInvitesLinkToTheApp(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	testsupport.RemoteAccount(t, store, "taken")
	root, csrf := loginIdentity(t, handler, "root")
	// Invites are member-only; admins come from setup or promotion.
	if w := identityRequest(handler, "POST", "/api/v2/admin/invites", `{"email":"new@example.com","admin":true}`, root, csrf, ""); w.Code != 400 {
		t.Fatalf("admin invite: %d", w.Code)
	}
	if w := identityRequest(handler, "POST", "/api/v2/admin/invites", `{"email":"taken@example.com"}`, root, csrf, ""); w.Code != 409 {
		t.Fatalf("taken email: %d", w.Code)
	}
	w := identityRequest(handler, "POST", "/api/v2/admin/invites", `{"email":"new@example.com"}`, root, csrf, "")
	if w.Code != 201 {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	created := decodeJSON[struct {
		Invite inviteJSON
		URL    string
	}](t, w)
	if !strings.HasPrefix(created.URL, "https://diffx.example.com/invite#t=") || created.Invite.Status != "pending" || created.Invite.UsedBy != nil || strings.Contains(w.Body.String(), "admin") {
		t.Fatalf("invite: %+v", created)
	}
	// The link works on this server's invite page.
	secret := strings.TrimPrefix(created.URL, "https://diffx.example.com/invite#t=")
	if lookup := identityRequest(handler, "POST", "/api/v2/invites/lookup", `{"token":"`+secret+`"}`, nil, "", ""); lookup.Code != 200 || !strings.Contains(lookup.Body.String(), "new@example.com") {
		t.Fatalf("lookup: %d %s", lookup.Code, lookup.Body.String())
	}
	listed := identityRequest(handler, "GET", "/api/v2/admin/invites", "", root, "", "")
	invites := decodeJSON[struct{ Invites []inviteJSON }](t, listed).Invites
	if len(invites) != 1 || invites[0].ID != created.Invite.ID || strings.Contains(listed.Body.String(), secret) {
		t.Fatalf("list: %s", listed.Body.String())
	}
	if w := identityRequest(handler, "DELETE", "/api/v2/admin/invites/"+created.Invite.ID, "", root, csrf, ""); w.Code != 204 {
		t.Fatalf("revoke: %d", w.Code)
	}
	if w := identityRequest(handler, "DELETE", "/api/v2/admin/invites/"+created.Invite.ID, "", root, csrf, ""); w.Code != 404 {
		t.Fatalf("revoke again: %d", w.Code)
	}
	if invites := decodeJSON[struct{ Invites []inviteJSON }](t, identityRequest(handler, "GET", "/api/v2/admin/invites", "", root, "", "")).Invites; len(invites) != 1 || invites[0].Status != "revoked" {
		t.Fatalf("revoked list: %+v", invites)
	}
}

func TestAdminSettingsAreStoredAppliedAndAnnounced(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	root, csrf := loginIdentity(t, handler, "root")
	if got := decodeJSON[settingsJSON](t, identityRequest(handler, "GET", "/api/v2/admin/settings", "", root, "", "")); got != (settingsJSON{Signup: true, PasswordSignup: true, PublicRetentionDays: 1, HistoryRetentionDays: 30}) {
		t.Fatalf("default settings: %+v", got)
	}
	for _, partial := range []string{`{"signup":false}`, `{"signup":false,"passwordSignup":true}`, `{"signup":false,"passwordSignup":true,"publicPullRequests":true}`, `{"signup":false,"passwordSignup":true,"publicPullRequests":true,"publicRetentionDays":1}`} {
		if w := identityRequest(handler, "PUT", "/api/v2/admin/settings", partial, root, csrf, ""); w.Code != 400 {
			t.Fatalf("partial settings %s: %d", partial, w.Code)
		}
	}
	for _, days := range []string{"0", "31", "-1"} {
		if w := identityRequest(handler, "PUT", "/api/v2/admin/settings", `{"signup":false,"passwordSignup":true,"publicPullRequests":true,"publicRetentionDays":`+days+`,"historyRetentionDays":30}`, root, csrf, ""); w.Code != 400 {
			t.Fatalf("public retention %s days: %d", days, w.Code)
		}
	}
	for _, days := range []string{"29", "366", "0"} {
		if w := identityRequest(handler, "PUT", "/api/v2/admin/settings", `{"signup":false,"passwordSignup":true,"publicPullRequests":true,"publicRetentionDays":1,"historyRetentionDays":`+days+`}`, root, csrf, ""); w.Code != 400 {
			t.Fatalf("history retention %s days: %d", days, w.Code)
		}
	}
	listener, err := store.Listen(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	listening, stop := context.WithCancel(context.Background())
	stopped := make(chan struct{})
	t.Cleanup(func() {
		stop()
		<-stopped
	})
	changes := make(chan pgstore.Notification, 8)
	go func() {
		defer close(stopped)
		_ = listener.Run(listening, func(change pgstore.Notification) { changes <- change })
	}()
	changed := settingsJSON{Signup: false, PasswordSignup: false, PublicPullRequests: true, PublicRetentionDays: 7, HistoryRetentionDays: 365}
	w := identityRequest(handler, "PUT", "/api/v2/admin/settings", `{"signup":false,"passwordSignup":false,"publicPullRequests":true,"publicRetentionDays":7,"historyRetentionDays":365}`, root, csrf, "")
	if got := decodeJSON[settingsJSON](t, w); w.Code != 200 || got != changed {
		t.Fatalf("put settings: %d %+v", w.Code, got)
	}
	if got := decodeJSON[settingsJSON](t, identityRequest(handler, "GET", "/api/v2/admin/settings", "", root, "", "")); got != changed {
		t.Fatalf("stored settings: %+v", got)
	}
	// This replica applies the change at once: signup closes and bootstrap reports it.
	if w := identityRequest(handler, "GET", "/api/v2/bootstrap", "", nil, "", ""); !strings.Contains(w.Body.String(), `"signupEnabled":false,"passwordSignupEnabled":false`) {
		t.Fatalf("bootstrap after change: %s", w.Body.String())
	}
	if w := identityRequest(handler, "POST", "/api/v2/auth/signup", `{"email":"late@example.com","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 404 {
		t.Fatalf("signup after closing: %d", w.Code)
	}
	timeout := time.After(10 * time.Second)
	for announced := false; !announced; {
		select {
		case change := <-changes:
			announced = change.Kind == pgstore.SettingsChanged
		case <-timeout:
			t.Fatal("settings change not announced")
		}
	}
}

func TestPasswordSetupCreatesTheFirstAdminOnce(t *testing.T) {
	store, handler := identityHandler(t, adminSettings)
	// Members may exist before any admin; setup still creates the first admin.
	testsupport.RemotePasswordAccount(t, store, "member@example.com", testPassword)
	if w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"`+strings.Repeat("x", 43)+`","email":"root@example.com","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 404 {
		t.Fatalf("setup before a secret: %d", w.Code)
	}
	secret, err := identityservice.New(store).PrepareSetup(t.Context())
	if err != nil || secret == "" {
		t.Fatalf("prepare: %v", err)
	}
	if w := identityRequest(handler, "GET", "/api/v2/setup", "", nil, "", ""); w.Code != 405 {
		t.Fatalf("setup GET: %d", w.Code)
	}
	if w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"`+secret+`","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 400 || !strings.Contains(w.Body.String(), "valid email address") {
		t.Fatalf("setup without email: %d %s", w.Code, w.Body.String())
	}
	if w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"wrong","email":"root@example.com","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 404 || !strings.Contains(w.Body.String(), "Setup link") {
		t.Fatalf("wrong secret: %d %s", w.Code, w.Body.String())
	}
	// Setup works whatever the admission settings say.
	testsupport.PutSettings(t, store, identityservice.Settings{})
	w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"`+secret+`","email":"root@example.com","password":"`+testPassword+`"}`, nil, "", "")
	if w.Code != 200 {
		t.Fatalf("setup: %d %s", w.Code, w.Body.String())
	}
	result := decodeJSON[bootstrapJSON](t, w)
	if result.User == nil || !result.User.Admin || result.User.Email != "root@example.com" || result.User.Method != identityservice.MethodPassword || result.CSRFToken == nil {
		t.Fatalf("setup bootstrap: %+v", result)
	}
	var cookie *http.Cookie
	for _, value := range w.Result().Cookies() {
		if value.Name == authhttp.SessionCookie && value.Value != "" {
			cookie = value
		}
	}
	if cookie == nil {
		t.Fatal("setup did not sign in")
	}
	if w := identityRequest(handler, "GET", "/api/v2/admin/accounts", "", cookie, "", ""); w.Code != 200 {
		t.Fatalf("admin after setup: %d", w.Code)
	}
	if w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"`+secret+`","email":"second@example.com","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 404 {
		t.Fatalf("reused secret: %d", w.Code)
	}
	if again, err := identityservice.New(store).PrepareSetup(t.Context()); err != nil || again != "" {
		t.Fatalf("setup after admin: %q %v", again, err)
	}
}

// setupFlow starts Google setup and completes the callback with these claims.
func setupFlow(t *testing.T, fake *fakeGoogle, handler http.Handler, secret, code, subject, email string, verified bool) *httptest.ResponseRecorder {
	t.Helper()
	authorize, flow, next := startSetup(t, handler, secret)
	if next.Value != setupReturn || next.MaxAge <= 0 {
		t.Fatalf("setup return cookie: %+v", next)
	}
	state := fake.authorize(t, authorize, code, subject, email, verified)
	return callbackWith(handler, state, code, flow, next)
}

func startSetup(t *testing.T, handler http.Handler, secret string) (string, *http.Cookie, *http.Cookie) {
	t.Helper()
	w := identityRequest(handler, "POST", "/api/v2/setup/google", `{"token":"`+secret+`"}`, nil, "", "")
	if w.Code != 200 {
		t.Fatalf("start setup: %d %s", w.Code, w.Body.String())
	}
	var flow, next *http.Cookie
	for _, cookie := range w.Result().Cookies() {
		switch cookie.Name {
		case flowCookie:
			flow = cookie
		case nextCookie:
			next = cookie
		}
	}
	if flow == nil || next == nil || !flow.HttpOnly || flow.Path != googleCallback {
		t.Fatalf("setup cookies: %+v %+v", flow, next)
	}
	return decodeJSON[struct{ AuthorizeURL string }](t, w).AuthorizeURL, flow, next
}

func admins(t *testing.T, store *pgstore.Store) []string {
	t.Helper()
	accounts, err := identityservice.New(store).AccountSummaries(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, account := range accounts {
		if account.Admin {
			names = append(names, account.Email+":"+string(account.Method))
		}
	}
	return names
}

func TestGoogleSetupCreatesOrPromotesTheFirstAdmin(t *testing.T) {
	fake := newFakeGoogle(t)
	settings := Settings{PublicURL: "https://diffx.example.com", Google: fake.settings()}
	prepare := func(t *testing.T, store *pgstore.Store) string {
		t.Helper()
		secret, err := identityservice.New(store).PrepareSetup(t.Context())
		if err != nil || secret == "" {
			t.Fatalf("prepare: %v", err)
		}
		return secret
	}

	t.Run("new account", func(t *testing.T) {
		// Setup creates the admin even with signup closed.
		store, handler := identityHandler(t, settings, identityservice.Settings{})
		secret := prepare(t, store)
		if w := identityRequest(handler, "POST", "/api/v2/setup/google", `{"token":"wrong"}`, nil, "", ""); w.Code != 404 || !strings.Contains(w.Body.String(), "Setup link") {
			t.Fatalf("wrong secret: %d %s", w.Code, w.Body.String())
		}
		// Google must verify the email that identifies the admin.
		if w := setupFlow(t, fake, handler, secret, "unverified", "subject-root", "root@example.com", false); w.Header().Get("Location") != "/?signin=failed" {
			t.Fatalf("unverified: %s", w.Header().Get("Location"))
		}
		w := setupFlow(t, fake, handler, secret, "verified", "subject-root", "Root@Example.com", true)
		if w.Code != http.StatusSeeOther || w.Header().Get("Location") != setupReturn {
			t.Fatalf("setup: %d %s", w.Code, w.Header().Get("Location"))
		}
		var session *http.Cookie
		for _, cookie := range w.Result().Cookies() {
			if cookie.Name == authhttp.SessionCookie && cookie.Value != "" {
				session = cookie
			}
		}
		if user := bootstrapUser(t, handler, session); user == nil || !user.Admin || user.Method != identityservice.MethodGoogle || user.Email != "root@example.com" {
			t.Fatalf("setup bootstrap: %+v", user)
		}
		if got := admins(t, store); len(got) != 1 || got[0] != "root@example.com:google" {
			t.Fatalf("admins: %v", got)
		}
		if w := identityRequest(handler, "POST", "/api/v2/setup/google", `{"token":"`+secret+`"}`, nil, "", ""); w.Code != 404 {
			t.Fatalf("used secret: %d", w.Code)
		}
	})

	t.Run("used secret during the flow", func(t *testing.T) {
		store, handler := identityHandler(t, settings)
		secret := prepare(t, store)
		authorize, flow, next := startSetup(t, handler, secret)
		if w := identityRequest(handler, "POST", "/api/v2/setup", `{"token":"`+secret+`","email":"root@example.com","password":"`+testPassword+`"}`, nil, "", ""); w.Code != 200 {
			t.Fatalf("password setup: %d", w.Code)
		}
		state := fake.authorize(t, authorize, "late", "subject-late", "late@example.com", true)
		if w := callbackWith(handler, state, "late", flow, next); w.Header().Get("Location") != "/?signin=failed" {
			t.Fatalf("used secret callback: %s", w.Header().Get("Location"))
		}
		if got := admins(t, store); len(got) != 1 || got[0] != "root@example.com:password" {
			t.Fatalf("admins: %v", got)
		}
	})

	t.Run("existing account", func(t *testing.T) {
		store, handler := identityHandler(t, settings)
		member := testsupport.RemoteAccount(t, store, "member")
		secret := prepare(t, store)
		w := setupFlow(t, fake, handler, secret, "member", "subject-"+member.ID, "member@example.com", true)
		if w.Code != http.StatusSeeOther || w.Header().Get("Location") != setupReturn {
			t.Fatalf("setup: %d %s", w.Code, w.Header().Get("Location"))
		}
		if got := admins(t, store); len(got) != 1 || got[0] != "member@example.com:google" {
			t.Fatalf("admins: %v", got)
		}
		// Later sign-ins return to the app, not the setup page.
		authorize, flow := startGoogle(t, handler, "/api/v2/auth/google", "{}")
		state := fake.authorize(t, authorize, "again", "subject-"+member.ID, "member@example.com", true)
		sessionFrom(t, callback(handler, state, "again", flow))
	})

	t.Run("disabled account", func(t *testing.T) {
		store, handler := identityHandler(t, settings)
		member := testsupport.RemoteAccount(t, store, "member")
		if err := store.SetAccountDisabled(t.Context(), member.ID, true, time.Now()); err != nil {
			t.Fatal(err)
		}
		secret := prepare(t, store)
		if w := setupFlow(t, fake, handler, secret, "disabled", "subject-"+member.ID, "member@example.com", true); w.Header().Get("Location") != "/?signin=failed" {
			t.Fatalf("disabled: %s", w.Header().Get("Location"))
		}
		if got := admins(t, store); len(got) != 0 {
			t.Fatalf("admins: %v", got)
		}
		// The refusal leaves the secret for another attempt.
		startSetup(t, handler, secret)
	})

	t.Run("without Google", func(t *testing.T) {
		store, handler := identityHandler(t, adminSettings)
		if w := identityRequest(handler, "POST", "/api/v2/setup/google", `{"token":"`+prepare(t, store)+`"}`, nil, "", ""); w.Code != 404 {
			t.Fatalf("setup Google without configuration: %d", w.Code)
		}
	})
}

func TestRemoteResponsesCarryTheContentSecurityPolicy(t *testing.T) {
	store, handler := identityHandler(t, Settings{PublicURL: "https://diffx.example.com"})
	session := testsupport.RemoteAdmin(t, store, "root@example.com", testPassword)
	cookie := &http.Cookie{Name: authhttp.SessionCookie, Value: session.Secret}
	for _, test := range []struct {
		path   string
		cookie *http.Cookie
	}{{"/", nil}, {"/settings", nil}, {"/assets/app.js", nil}, {"/oauth/consent", nil}, {"/api/v2/bootstrap", nil}, {"/api/v2/contexts", nil}, {"/api/v2/contexts", cookie}, {"/api/v2/admin/accounts", nil}, {"/api/v2/admin/accounts", cookie}, {"/.well-known/oauth-authorization-server", nil}} {
		w := identityRequest(handler, "GET", test.path, "", test.cookie, "", "")
		policy := w.Header().Get("Content-Security-Policy")
		if policy != contentSecurityPolicy || w.Header().Get("X-Frame-Options") != "DENY" {
			t.Fatalf("%s: %d policy %q", test.path, w.Code, policy)
		}
	}
	for _, directive := range []string{"default-src 'self'", "script-src 'self' 'wasm-unsafe-eval';", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"} {
		if !strings.Contains(contentSecurityPolicy, directive) {
			t.Fatalf("policy lacks %q", directive)
		}
	}
	if strings.Contains(contentSecurityPolicy, "unsafe-eval'") && !strings.Contains(contentSecurityPolicy, "wasm-unsafe-eval") || strings.Contains(contentSecurityPolicy, "script-src 'self' 'unsafe-inline'") {
		t.Fatal("policy admits inline or evaluated scripts")
	}
}
