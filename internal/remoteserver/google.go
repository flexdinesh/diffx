package remoteserver

import (
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/flexdinesh/diffx/internal/authhttp"

	"github.com/flexdinesh/diffx/internal/identityservice"
)

const (
	googleCallback = "/api/v2/auth/google/callback"
	// flowCookie binds a Google authorization to the browser that started it,
	// so a forged callback cannot sign a victim into another account.
	flowCookie = "diffx_google_flow"
	// nextCookie carries the app page a successful sign-in opens.
	nextCookie = "diffx_google_next"
)

// googleNext lists the app pages a sign-in may return to; anything else is
// refused, so the callback never redirects off the app.
var googleNext = map[string]bool{"/settings/github": true}

// returnAllowed admits the listed pages and a pending OAuth consent page.
func returnAllowed(next string) bool { return googleNext[next] || consentReturn(next) }

// setupReturn is the page Google first-admin setup opens: the settings, where
// admins administer the server. Only setup starts choose it.
const setupReturn = "/settings"

// setupInvalid refuses a setup secret that is unknown, expired or used.
const setupInvalid = "Setup link is invalid, expired or already used"

// googleStart begins Google sign-in, optionally from an invite link or the
// first-admin setup secret. It is an authentication form: the caller already
// bounded admission.
func (remote *transport) googleStart(w http.ResponseWriter, r *http.Request) {
	var token, next string
	switch r.URL.Path {
	case "/api/v2/invites/google", "/api/v2/setup/google":
		var input struct {
			Token string `json:"token"`
		}
		if !authhttp.DecodeJSON(w, r, &input) {
			return
		}
		token = input.Token
	default:
		var input struct {
			Next string `json:"next"`
		}
		if !authhttp.DecodeJSON(w, r, &input) {
			return
		}
		if input.Next != "" && !returnAllowed(input.Next) {
			authhttp.Problem(w, 400, "Unsupported return page")
			return
		}
		next = input.Next
	}
	var authorize, binding string
	var err error
	if r.URL.Path == "/api/v2/setup/google" {
		next = setupReturn
		authorize, binding, err = remote.identity.StartGoogleSetup(r.Context(), token)
		if errors.Is(err, identityservice.ErrNotFound) {
			authhttp.Problem(w, 404, setupInvalid)
			return
		}
	} else {
		authorize, binding, err = remote.identity.StartGoogle(r.Context(), token)
	}
	if err != nil {
		googleError(w, r, err)
		return
	}
	lifetime := int(identityservice.GoogleFlowLifetime / time.Second)
	http.SetCookie(w, &http.Cookie{Name: flowCookie, Value: binding, Path: googleCallback, MaxAge: lifetime,
		HttpOnly: true, Secure: !remote.settings.InsecureCookies, SameSite: http.SameSiteLaxMode})
	// Each start replaces an earlier flow's return page.
	if next == "" {
		lifetime = -1
	}
	http.SetCookie(w, &http.Cookie{Name: nextCookie, Value: next, Path: googleCallback, MaxAge: lifetime,
		HttpOnly: true, Secure: !remote.settings.InsecureCookies, SameSite: http.SameSiteLaxMode})
	authhttp.WriteJSON(w, 200, struct {
		AuthorizeURL string `json:"authorizeUrl"`
	}{authorize})
}

// inviteLookup resolves an invite secret for the invite page, which offers the
// deployment's sign-in methods. The secret comes
// in the body so it never appears in request logs.
func (remote *transport) inviteLookup(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Token string `json:"token"`
	}
	if !authhttp.DecodeJSON(w, r, &input) {
		return
	}
	invite, err := remote.identity.PendingInvite(r.Context(), input.Token)
	if err != nil {
		googleError(w, r, err)
		return
	}
	authhttp.WriteJSON(w, 200, struct {
		Email     string `json:"email"`
		ExpiresAt int64  `json:"expiresAt"`
	}{invite.Email, invite.ExpiresAt.UnixMilli()})
}

func googleError(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, identityservice.ErrGoogleDisabled):
		http.NotFound(w, r)
	case errors.Is(err, identityservice.ErrNotFound):
		authhttp.Problem(w, 404, "Invite link is invalid, expired or already used")
	default:
		authhttp.IdentityError(w, err)
	}
}

// googleCallbackRoute completes Google sign-in and Google first-admin setup.
// It is a cross-site top-level navigation, so it runs before the same-origin
// check; the state and the flow cookie authenticate it. Every outcome
// redirects to the app.
func (remote *transport) googleCallbackRoute(w http.ResponseWriter, r *http.Request) {
	if !remote.identity.GoogleEnabled() {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet {
		authhttp.Problem(w, 405, "Method not allowed")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: flowCookie, Path: googleCallback, MaxAge: -1, HttpOnly: true, Secure: !remote.settings.InsecureCookies, SameSite: http.SameSiteLaxMode})
	http.SetCookie(w, &http.Cookie{Name: nextCookie, Path: googleCallback, MaxAge: -1, HttpOnly: true, Secure: !remote.settings.InsecureCookies, SameSite: http.SameSiteLaxMode})
	target, setup := "/", false
	if cookie, err := r.Cookie(nextCookie); err == nil {
		switch {
		case cookie.Value == setupReturn:
			target, setup = setupReturn, true
		case returnAllowed(cookie.Value):
			target = cookie.Value
		}
	}
	query := r.URL.Query()
	if query.Get("error") != "" || query.Get("code") == "" {
		http.Redirect(w, r, "/?signin=cancelled", http.StatusSeeOther)
		return
	}
	var binding string
	if cookie, err := r.Cookie(flowCookie); err == nil {
		binding = cookie.Value
	}
	session, err := remote.identity.CompleteGoogle(r.Context(), identityservice.AudienceMembers, query.Get("state"), binding, query.Get("code"))
	outcome := ""
	switch {
	case err == nil:
		remote.cookie(w, session.Secret, session.ExpiresAt)
	case errors.Is(err, identityservice.ErrNoAccount):
		outcome = "no-account"
	case errors.Is(err, identityservice.ErrInviteMismatch):
		outcome = "invite-mismatch"
	case errors.Is(err, identityservice.ErrConflict):
		outcome = "email-taken"
	case errors.Is(err, identityservice.ErrNotFound) && !setup:
		outcome = "invite-invalid"
	default:
		// A used or expired setup secret fails like a refusal.
		if !errors.Is(err, identityservice.ErrAuthentication) && !errors.Is(err, identityservice.ErrNotFound) {
			log.Printf("Google sign-in: %v", err)
		}
		outcome = "failed"
	}
	if outcome != "" {
		target = "/?signin=" + outcome
	}
	http.Redirect(w, r, target, http.StatusSeeOther)
}
