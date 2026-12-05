package remoteserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/flexdinesh/diffx/internal/authhttp"
	"github.com/flexdinesh/diffx/internal/identityservice"
	"github.com/flexdinesh/diffx/internal/pgstore"
)

const adminAPI = "/api/v2/admin/"

// adminRoute reports a route of the administration API.
func adminRoute(path string) bool {
	return path == strings.TrimSuffix(adminAPI, "/") || strings.HasPrefix(path, adminAPI)
}

type adminAccountJSON struct {
	ID        string                 `json:"id"`
	Email     string                 `json:"email"`
	Method    identityservice.Method `json:"method"`
	Admin     bool                   `json:"admin"`
	Disabled  bool                   `json:"disabled"`
	CreatedAt int64                  `json:"createdAt"`
}

type inviteJSON struct {
	ID        string                       `json:"id"`
	Email     string                       `json:"email"`
	Status    identityservice.InviteStatus `json:"status"`
	CreatedAt int64                        `json:"createdAt"`
	ExpiresAt int64                        `json:"expiresAt"`
	UsedBy    *string                      `json:"usedBy"`
}

func projectInvite(invite identityservice.Invite, now time.Time) inviteJSON {
	result := inviteJSON{ID: invite.ID, Email: invite.Email, Status: invite.Status(now), CreatedAt: invite.CreatedAt.UnixMilli(), ExpiresAt: invite.ExpiresAt.UnixMilli()}
	if invite.UsedBy != "" {
		result.UsedBy = &invite.UsedBy
	}
	return result
}

type settingsJSON struct {
	Signup               bool `json:"signup"`
	PasswordSignup       bool `json:"passwordSignup"`
	PublicPullRequests   bool `json:"publicPullRequests"`
	PublicRetentionDays  int  `json:"publicRetentionDays"`
	HistoryRetentionDays int  `json:"historyRetentionDays"`
}

func projectSettings(settings identityservice.Settings) settingsJSON {
	return settingsJSON{Signup: settings.Signup, PasswordSignup: settings.PasswordSignup,
		PublicPullRequests: settings.PublicPullRequests, PublicRetentionDays: settings.PublicRetentionDays,
		HistoryRetentionDays: settings.HistoryRetentionDays}
}

// unknownRoute answers exactly as the app answers an API route it does not
// have, so administration is indistinguishable from absent routes.
func unknownRoute(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "about:blank", "title": "Request Failed", "status": http.StatusNotFound, "detail": "Unknown API route"})
}

// admin serves the administration API to admins' browser sessions. Every
// other caller, anonymous, signed in or holding a bearer credential, valid or
// not, finds no such routes.
func (remote *transport) admin(w http.ResponseWriter, r *http.Request, p principal, err error) {
	if err != nil && !errors.Is(err, identityservice.ErrAuthentication) {
		authhttp.IdentityError(w, err)
		return
	}
	if err != nil || p.session == nil || !remote.identity.Administers(p.account) {
		unknownRoute(w)
		return
	}
	if authhttp.Unsafe(r.Method) && !authhttp.ValidCSRF(r, p.session.CSRFToken) {
		authhttp.Problem(w, 403, "CSRF token required")
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, adminAPI)
	switch {
	case rest == "accounts" || strings.HasPrefix(rest, "accounts/"):
		remote.adminAccounts(w, r, p.account, strings.TrimPrefix(rest, "accounts"))
	case rest == "invites" || strings.HasPrefix(rest, "invites/"):
		remote.adminInvites(w, r, strings.TrimPrefix(rest, "invites"))
	case rest == "settings":
		remote.adminSettings(w, r, p.account)
	default:
		unknownRoute(w)
	}
}

// adminAccounts lists accounts and applies an admin's actions to another
// account; rest follows /accounts.
func (remote *transport) adminAccounts(w http.ResponseWriter, r *http.Request, actor identityservice.Account, rest string) {
	if rest == "" {
		if r.Method != http.MethodGet {
			authhttp.Problem(w, 405, "Method not allowed")
			return
		}
		summaries, err := remote.identity.AccountSummaries(r.Context())
		if err != nil {
			authhttp.IdentityError(w, err)
			return
		}
		accounts := make([]adminAccountJSON, 0, len(summaries))
		for _, account := range summaries {
			accounts = append(accounts, adminAccountJSON{ID: account.ID, Email: account.Email, Method: account.Method,
				Admin: account.Admin, Disabled: account.Disabled, CreatedAt: account.CreatedAt.UnixMilli()})
		}
		authhttp.WriteJSON(w, 200, struct {
			Accounts []adminAccountJSON `json:"accounts"`
		}{accounts})
		return
	}
	id, action, _ := strings.Cut(strings.TrimPrefix(rest, "/"), "/")
	method := map[string]string{"": http.MethodDelete, "disable": http.MethodPost, "enable": http.MethodPost, "admin": http.MethodPut, "password-reset": http.MethodPost}
	expected, known := method[action]
	if id == "" || !known {
		unknownRoute(w)
		return
	}
	if r.Method != expected {
		authhttp.Problem(w, 405, "Method not allowed")
		return
	}
	var err error
	switch action {
	case "":
		err = remote.identity.DeleteAccount(r.Context(), actor.ID, id)
	case "disable":
		err = remote.identity.DisableAccount(r.Context(), actor.ID, id)
	case "enable":
		err = remote.identity.EnableAccount(r.Context(), actor.ID, id)
	case "admin":
		var input struct {
			Admin *bool `json:"admin"`
		}
		if !authhttp.DecodeJSON(w, r, &input) {
			return
		}
		if input.Admin == nil {
			authhttp.Problem(w, 400, "Malformed request")
			return
		}
		err = remote.identity.SetAdmin(r.Context(), actor.ID, id, *input.Admin)
	case "password-reset":
		_, secret, err := remote.identity.ResetPassword(r.Context(), id)
		if err != nil {
			authhttp.IdentityError(w, err)
			return
		}
		authhttp.WriteJSON(w, 201, struct {
			URL       string `json:"url"`
			ExpiresAt int64  `json:"expiresAt"`
		}{resetURL(remote.origin(r), secret), time.Now().Add(identityservice.PasswordResetLifetime).UnixMilli()})
		return
	}
	if err != nil {
		authhttp.IdentityError(w, err)
		return
	}
	w.WriteHeader(204)
}

// adminInvites lists, creates and revokes member invites; rest follows
// /invites. The link carries its secret in the fragment and is returned only
// at creation.
func (remote *transport) adminInvites(w http.ResponseWriter, r *http.Request, rest string) {
	if rest == "" {
		switch r.Method {
		case http.MethodGet:
			invites, err := remote.identity.Invites(r.Context())
			if err != nil {
				authhttp.IdentityError(w, err)
				return
			}
			now := time.Now()
			values := make([]inviteJSON, 0, len(invites))
			for _, invite := range invites {
				values = append(values, projectInvite(invite, now))
			}
			authhttp.WriteJSON(w, 200, struct {
				Invites []inviteJSON `json:"invites"`
			}{values})
		case http.MethodPost:
			var input struct {
				Email string `json:"email"`
			}
			if !authhttp.DecodeJSON(w, r, &input) {
				return
			}
			invite, secret, err := remote.identity.CreateInvite(r.Context(), input.Email)
			if errors.Is(err, identityservice.ErrConflict) {
				authhttp.Problem(w, 409, "An account already uses this email")
				return
			}
			if err != nil {
				authhttp.IdentityError(w, err)
				return
			}
			authhttp.WriteJSON(w, 201, struct {
				Invite inviteJSON `json:"invite"`
				URL    string     `json:"url"`
			}{projectInvite(invite, invite.CreatedAt), remote.origin(r) + "/invite#t=" + secret})
		default:
			authhttp.Problem(w, 405, "Method not allowed")
		}
		return
	}
	id := strings.TrimPrefix(rest, "/")
	if id == "" || strings.Contains(id, "/") {
		unknownRoute(w)
		return
	}
	if r.Method != http.MethodDelete {
		authhttp.Problem(w, 405, "Method not allowed")
		return
	}
	if err := remote.identity.RevokeInvite(r.Context(), id); err != nil {
		authhttp.IdentityError(w, err)
		return
	}
	w.WriteHeader(204)
}

// adminSettings reads the stored admission settings and applies an admin's
// change, which this replica keeps at once and every replica reloads from its
// notification.
func (remote *transport) adminSettings(w http.ResponseWriter, r *http.Request, actor identityservice.Account) {
	switch r.Method {
	case http.MethodGet:
		settings, err := remote.identity.LoadSettings(r.Context())
		if err != nil {
			authhttp.IdentityError(w, err)
			return
		}
		authhttp.WriteJSON(w, 200, projectSettings(settings))
	case http.MethodPut:
		// A change replaces every setting.
		var input struct {
			Signup               *bool `json:"signup"`
			PasswordSignup       *bool `json:"passwordSignup"`
			PublicPullRequests   *bool `json:"publicPullRequests"`
			PublicRetentionDays  *int  `json:"publicRetentionDays"`
			HistoryRetentionDays *int  `json:"historyRetentionDays"`
		}
		if !authhttp.DecodeJSON(w, r, &input) {
			return
		}
		if input.Signup == nil || input.PasswordSignup == nil || input.PublicPullRequests == nil || input.PublicRetentionDays == nil || input.HistoryRetentionDays == nil {
			authhttp.Problem(w, 400, "Malformed request")
			return
		}
		settings := identityservice.Settings{Signup: *input.Signup, PasswordSignup: *input.PasswordSignup,
			PublicPullRequests: *input.PublicPullRequests, PublicRetentionDays: *input.PublicRetentionDays,
			HistoryRetentionDays: *input.HistoryRetentionDays}
		err := remote.identity.PutSettings(r.Context(), actor.ID, settings)
		switch {
		case errors.Is(err, identityservice.ErrInvalidSettings):
			authhttp.Problem(w, 400, "Public retention must be 1–30 days")
		case errors.Is(err, identityservice.ErrInvalidHistoryRetention):
			authhttp.Problem(w, 400, "History retention must be 30–365 days")
		case err != nil:
			authhttp.IdentityError(w, err)
		default:
			authhttp.WriteJSON(w, 200, projectSettings(settings))
		}
	default:
		authhttp.Problem(w, 405, "Method not allowed")
	}
}

// origin is the server's browser-facing origin for links: the public URL, or
// without one the origin the admin is browsing, which the same-origin check
// already bound to this host.
func (remote *transport) origin(r *http.Request) string {
	if remote.settings.PublicURL != "" {
		return strings.TrimSuffix(remote.settings.PublicURL, "/")
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return origin
	}
	return "http://" + r.Host
}

// resetURL links every account, admins included, to the app's reset page.
func resetURL(origin, secret string) string {
	return origin + "/reset-password#t=" + secret
}

// ResetPassword issues a reset link for a password account's email, for
// offline recovery. origin is the server's browser-facing origin.
func ResetPassword(ctx context.Context, store *pgstore.Store, origin, email string) (string, error) {
	_, secret, err := identityservice.New(store).ResetPasswordByEmail(ctx, email)
	if err != nil {
		return "", err
	}
	return resetURL(strings.TrimSuffix(origin, "/"), secret), nil
}
