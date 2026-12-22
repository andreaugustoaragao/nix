// Run explicitly on a Tyler host: go test -v home/cli/tyler-vault-ext/desktop_test.go
// No everyday browser, real account, inherited D-Bus or desktop session.
package desktop_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const fixturePassword = "fictional-local-fixture"
const fixtureSeed = "JBSWY3DPEHPK3PXP"

func fixtureCode(tick int64) string {
	key, _ := base32.StdEncoding.DecodeString(fixtureSeed)
	mac := hmac.New(sha1.New, key)
	binary.Write(mac, binary.BigEndian, tick)
	sum := mac.Sum(nil)
	n := binary.BigEndian.Uint32(sum[sum[19]&15:]) & 0x7fffffff
	return fmt.Sprintf("%06d", n%1000000)
}

func TestSharedDesktop(t *testing.T) {
	// Use a short, fresh XDG_RUNTIME_DIR for Unix sockets. Never inherit an
	// existing profile, compositor, accounts browser or task ticket.
	dir, err := os.MkdirTemp("/tmp", "tv-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	env := []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + dir, "XDG_RUNTIME_DIR=" + dir,
		"XDG_CONFIG_HOME=" + dir + "/cfg", "XDG_DATA_HOME=" + dir + "/data",
		"XDG_CACHE_HOME=" + dir + "/cache", "TYLER_TASK_KEY=local-test",
	}
	if config := os.Getenv("FONTCONFIG_FILE"); config != "" {
		env = append(env, "FONTCONFIG_FILE="+config)
	}
	command := func(bin string, args ...string) *exec.Cmd {
		c := exec.CommandContext(ctx, bin, args...)
		c.Env, c.Dir = env, dir
		return c
	}
	write := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(dir+"/cfg/tyler", 0700); err != nil {
		t.Fatal(err)
	}
	write("bus.conf", `<busconfig><type>session</type><listen>unix:path=`+dir+`/bus</listen><policy context="default"><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>`)
	write("cfg/tyler/config.toml", `[profiles.automation-work.vault]
server_url = ""
email = ""
[profiles.automation-work.agent]
mcp_enabled = true
blind_vault_login = true
trust_level = "autonomous"
`)
	start := func(bin string, args ...string) func() {
		c := command(bin, args...)
		var diagnostics bytes.Buffer
		c.Stderr = &diagnostics
		c.WaitDelay = 2 * time.Second
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		return func() {
			if bin == "tyler" {
				_ = command("tylerctl", "--profile", "automation-work", "quit").Run()
			} else {
				_ = c.Process.Signal(syscall.SIGTERM)
			}
			fallback := time.AfterFunc(5*time.Second, func() { _ = c.Process.Kill() })
			defer fallback.Stop()
			if err := c.Wait(); bin == "tyler" && err != nil {
				t.Errorf("unclean Tyler shutdown: %v", err)
				for line := range strings.SplitSeq(diagnostics.String(), "\n") {
					if strings.Contains(line, "FATAL:") || strings.Contains(line, "Fontconfig error:") {
						t.Log(strings.SplitN(line, "] ", 2)[0])
					}
				}
			}
		}
	}
	wait := func(name string) {
		for i := 0; i < 150; i++ {
			if info, err := os.Stat(dir + "/" + name); err == nil && info.Mode()&os.ModeSocket != 0 {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("missing isolated socket %s", name)
	}
	defer start("dbus-daemon", "--nofork", "--config-file="+dir+"/bus.conf")()
	wait("bus")
	env = append(env, "DBUS_SESSION_BUS_ADDRESS=unix:path="+dir+"/bus", "DBUS_SYSTEM_BUS_ADDRESS=unix:path="+dir+"/bus")
	defer start("tyler", "--headless", "--profile=automation-work")()
	wait("tyler/automation-work/agent.sock")
	wait("tyler/automation-work/vault-admin.sock")
	var clicks, logins atomic.Int32
	var passwordAccepted, verifiedPasskey, expired atomic.Bool
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	encodedKey := base64.RawURLEncoding.EncodeToString(der)
	challenge := make([]byte, 32)
	rand.Read(challenge)
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		cookie, _ := r.Cookie("fixture")
		signedIn := cookie != nil && cookie.Value == "yes"
		switch r.URL.Path {
		case "/":
			if signedIn && !expired.Load() {
				fmt.Fprint(w, `<h1>Fixture dashboard</h1><form method="post" action="/check"><button id="check">Check fixture</button></form>`)
				return
			}
			fmt.Fprint(w, `<form method="post" action="/login"><input name="username" autocomplete="username"><input name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`)
		case "/login":
			user, password := "fixture", fixturePassword
			if expired.Load() {
				user, password = "other", "synthetic-other"
			}
			if r.PostFormValue("username") != user || r.PostFormValue("password") != password {
				w.WriteHeader(403)
				return
			}
			passwordAccepted.Store(true)
			fmt.Fprint(w, `<form method="post" action="/verify"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>`)
		case "/verify":
			code, tick := r.PostFormValue("code"), time.Now().Unix()/30
			if !passwordAccepted.Swap(false) || (code != fixtureCode(tick) && code != fixtureCode(tick-1)) {
				w.WriteHeader(403)
				return
			}
			expired.Store(false)
			logins.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "fixture", Value: "yes", Path: "/", HttpOnly: true})
			http.Redirect(w, r, "/", 303)
		case "/entry":
			fmt.Fprint(w, `<p id="entry">Continue</p>`)
		case "/spa-login":
			fmt.Fprint(w, `<!doctype html><html><head><style>
			#slide1 { opacity: 1; transition: opacity 120ms linear; }
			#slide1.fade { opacity: 0; }
			#slide2 { display: none; }
			#slide2.active { display: block; }
			</style></head><body>
			<form id="slide1"><input name="username" autocomplete="username"><button type="submit">Next</button></form>
			<form id="slide2" method="post" action="/spa-password"><input name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>
			<script>
			document.getElementById('slide1').addEventListener('submit', e => {
			  e.preventDefault();
			  const u = e.target.querySelector('input[name="username"]').value;
			  if (u !== 'other') return;
			  requestAnimationFrame(() => {
			    const s1 = document.getElementById('slide1');
			    s1.addEventListener('transitionend', () => {
			      s1.style.display = 'none';
			      document.getElementById('slide2').classList.add('active');
			    }, { once: true });
			    s1.classList.add('fade');
			  });
			});
			</script></body></html>`)
		case "/spa-password":
			if r.PostFormValue("password") != "synthetic-other" {
				w.WriteHeader(403)
				return
			}
			fmt.Fprint(w, `<p id="spa-done">SPA Signed In</p>`)
		case "/passkey":
			trigger := map[string]string{
				"load":  "start()",
				"click": `document.getElementById('start').onclick = start`,
				"async": "setTimeout(start, 250)",
			}[r.URL.Query().Get("trigger")]
			fmt.Fprintf(w, `<button id="start">Sign in</button><script>
			const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
			const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b)));
			function start() {
			navigator.credentials.get({publicKey: {rpId: 'localhost', challenge: bytes('%s'),
			  allowCredentials: [{type:'public-key', id:bytes('Zml4dHVyZQ==')}]}})
			.then(async ({response:r}) => {
			  const res = await fetch('/assert', {method:'POST',body:JSON.stringify({
			    Client:b64(r.clientDataJSON), Auth:b64(r.authenticatorData), Sig:b64(r.signature)})});
			  if(res.ok) location.replace('/');
			}).catch(e => document.body.textContent = e.name);
			document.body.id = 'pending';
			}
			%s;</script>`, base64.StdEncoding.EncodeToString(challenge), trigger)
		case "/assert":
			var data struct{ Client, Auth, Sig []byte }
			var client struct{ Type, Origin, Challenge string }
			rp := sha256.Sum256([]byte("localhost"))
			if json.NewDecoder(r.Body).Decode(&data) != nil || json.Unmarshal(data.Client, &client) != nil ||
				client.Type != "webauthn.get" || client.Origin != "http://"+r.Host || client.Challenge != base64.RawURLEncoding.EncodeToString(challenge) ||
				len(data.Auth) < 37 || !bytes.Equal(rp[:], data.Auth[:32]) || data.Auth[32]&1 == 0 {
				w.WriteHeader(403)
				return
			}
			hash := sha256.Sum256(data.Client)
			digest := sha256.Sum256(append(data.Auth, hash[:]...))
			if !ecdsa.VerifyASN1(&key.PublicKey, digest[:], data.Sig) {
				w.WriteHeader(403)
				return
			}
			verifiedPasskey.Store(true)
			http.SetCookie(w, &http.Cookie{Name: "fixture", Value: "yes", Path: "/", HttpOnly: true})
		case "/check":
			if !signedIn || r.Method != "POST" {
				w.WriteHeader(403)
				return
			}
			clicks.Add(1)
			fmt.Fprint(w, `<p id="done">Done</p>`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer app.Close()
	invoke := func(t *testing.T, c *exec.Cmd, op string) string {
		t.Helper()
		out, err := c.Output()
		if bytes.Contains(out, []byte(fixturePassword)) || bytes.Contains(out, []byte(fixtureSeed)) || bytes.Contains(out, []byte("synthetic-other")) || bytes.Contains(out, []byte("disposable-test-only")) || bytes.Contains(out, []byte(encodedKey)) {
			t.Fatalf("%s returned a fixture secret", op)
		}
		if err != nil {
			t.Fatalf("%s failed: %v", op, err)
		}
		return string(out)
	}
	admin := func(op, input string) string {
		t.Helper()
		c := command("tyler-vault-ctl", "--profile", "work", "call", op)
		c.Stdin = strings.NewReader(input)
		return invoke(t, c, op)
	}
	// No graphical owner surface exists in this check. An unavailable window
	// must never be reported as a completed setup or a successful sign-in.
	setup := command("tyler-vault-ctl", "--profile", "work", "call", "open_setup")
	setup.Stdin = strings.NewReader(`{}`)
	var setupError bytes.Buffer
	setup.Stderr = &setupError
	if err := setup.Run(); err == nil || !strings.Contains(setupError.String(), "Agent Vault setup window unavailable.") {
		t.Fatal("headless Agent Vault setup did not report unavailable")
	}
	admin("create", `{"mode":"manual","password":"disposable-test-only"}`)
	admin("save", fmt.Sprintf(`{"kind":"login","alias":"fixture","origins":[%q],"fields":{"username":"fixture","password":%q,"totp":%q,"mode":"web_app"}}`, app.URL, fixturePassword, fixtureSeed))
	client := func(t *testing.T) func(string, string) string {
		return func(tool, args string) string {
			t.Helper()
			return invoke(t, command("tyler-mcp", "--profile", "automation-work", "call", tool, args), tool)
		}
	}
	call := client(t)
	for i := 1; i <= 3; i++ {
		if i == 3 {
			admin("save", fmt.Sprintf(`{"kind":"login","alias":"second","origins":[%q],"fields":{"username":"other","password":"synthetic-other","totp":%q}}`, app.URL, fixtureSeed))
			var list struct{ Items []struct{ Alias, ID string } }
			if json.Unmarshal([]byte(invoke(t, command("tyler-vault-ctl", "--profile", "work", "list"), "list")), &list) != nil || len(list.Items) != 2 {
				t.Fatal("invalid item metadata")
			}
			for _, item := range list.Items {
				if item.Alias == "second" {
					admin("desktop_preference", fmt.Sprintf(`{"origin":%q,"item":%q}`, app.URL, item.ID))
				}
			}
			admin("lock", `{}`)
			// Pi and OMP classify only this specific diagnostic as retryable.
			invalid := command("tyler-vault-ctl", "--profile", "work", "call", "unlock")
			invalid.Stdin = strings.NewReader(`{"password":"synthetic-mistype"}`)
			var diagnostic bytes.Buffer
			invalid.Stderr = &diagnostic
			if err := invalid.Run(); err == nil || invalid.ProcessState == nil || invalid.ProcessState.ExitCode() != 1 ||
				strings.TrimSpace(diagnostic.String()) != "tyler-vault-ctl: Unlock failed or vault data is damaged" {
				t.Fatal("unexpected unlock diagnostic for disposable vault")
			}
			admin("unlock", `{"password":"disposable-test-only"}`)
			expired.Store(true)
		}
		call("desktop_task", fmt.Sprintf(`{"op":"start","url":%q,"label":"local test"}`, app.URL))
		if i != 2 {
			for _, step := range []struct{ selector, name string }{{"input[name=username]", "login"}, {"input[name=code]", "totp"}} {
				call("wait_for", fmt.Sprintf(`{"selector":%q}`, step.selector))
				var result struct{ Source, Status string }
				data := call("request_vault_login", fmt.Sprintf(`{"step":%q}`, step.name))
				if json.Unmarshal([]byte(data), &result) != nil || result.Source != "agent_vault" || result.Status != "filled_and_submitted" {
					t.Fatalf("%s not confirmed: %q", step.name, result.Status)
				}
			}
		}
		call("wait_for", `{"selector":"#check"}`)
		if !strings.Contains(call("observe_page", `{}`), "Fixture dashboard") {
			t.Fatal("no signed-in page")
		}
		call("locator_action", `{"op":"click","locator":{"css":"#check"}}`)
		call("wait_for", `{"selector":"#done"}`)
		call("desktop_task", `{"op":"finish"}`)
		if int(logins.Load()) != (i+1)/2 || int(clicks.Load()) != i {
			t.Fatal("unexpected login or click count")
		}
		t.Logf("task %d: signed-in observation and click verified, total logins: %d", i, logins.Load())
	}
	call("desktop_task", fmt.Sprintf(`{"op":"start","url":%q,"label":"no login form"}`, app.URL+"/entry"))
	call("wait_for", `{"selector":"#entry"}`)
	var unsupported struct{ Status, Reason string }
	response := call("request_vault_login", `{"step":"login"}`)
	call("desktop_task", `{"op":"finish"}`)
	if json.Unmarshal([]byte(response), &unsupported) != nil || unsupported.Status != "no_visible_fields" || unsupported.Reason != "unsupported_page" {
		t.Fatal("missing sign-in controls were not diagnosed")
	}
	t.Run("spa_transition", func(t *testing.T) {
		call := client(t)
		call("desktop_task", fmt.Sprintf(`{"op":"start","url":%q,"label":"spa fixture"}`, app.URL+"/spa-login"))
		defer call("desktop_task", `{"op":"finish"}`)
		call("wait_for", `{"selector":"#slide1 input[name=username]"}`)
		var step1 struct{ Source, Status string }
		if out := call("request_vault_login", `{"step":"login"}`); json.Unmarshal([]byte(out), &step1) != nil || step1.Source != "agent_vault" || step1.Status != "filled_and_submitted" {
			t.Fatalf("spa login step not confirmed: %q", step1.Status)
		}
		call("wait_for", `{"selector":"#slide2.active input[name=password]"}`)
		var step2 struct{ Source, Status string }
		if out := call("request_vault_login", `{"step":"password_step"}`); json.Unmarshal([]byte(out), &step2) != nil || step2.Source != "agent_vault" || step2.Status != "filled_and_submitted" {
			t.Fatalf("spa password step not confirmed: %q", step2.Status)
		}
		call("wait_for", `{"selector":"#spa-done"}`)
		if !strings.Contains(call("observe_page", `{}`), "SPA Signed In") {
			t.Fatal("spa transition did not reach signed-in page")
		}
	})
	// A distinct loopback origin: no session cookie from the password test.
	origin := strings.Replace(app.URL, "127.0.0.1", "localhost", 1)
	admin("save", fmt.Sprintf(`{"kind":"login","alias":"local-key","origins":[%q],"fields":{"username":"fixture","mode":"web_app","passkey_rp_id":"localhost","passkey_credential_id":"Zml4dHVyZQ","passkey_user_handle":"bG9jYWw","passkey_private_key":%q}}`, origin, encodedKey))
	for _, trigger := range []string{"load", "navigate", "click", "async"} {
		t.Run(trigger, func(t *testing.T) {
			call := client(t)
			verifiedPasskey.Store(false)
			before := clicks.Load()
			url := origin + "/passkey?trigger=" + trigger
			if trigger == "navigate" {
				url = origin + "/entry"
			}
			call("desktop_task", fmt.Sprintf(`{"op":"start","url":%q,"label":"passkey fixture"}`, url))
			defer call("desktop_task", `{"op":"finish"}`)
			if trigger == "navigate" {
				call("wait_for", `{"selector":"#entry"}`)
				call("navigate", fmt.Sprintf(`{"url":%q}`, origin+"/passkey?trigger=load"))
			}
			if trigger == "click" {
				call("wait_for", `{"selector":"#start"}`)
				call("locator_action", `{"op":"click","locator":{"css":"#start"}}`)
			}
			call("wait_for", `{"selector":"#pending"}`)
			var signed struct{ Source, Status string }
			out := call("request_vault_login", `{"step":"passkey"}`)
			if json.Unmarshal([]byte(out), &signed) != nil || signed.Source != "agent_vault" || signed.Status != "passkey_signed" {
				t.Fatalf("passkey not confirmed: %q", signed.Status)
			}
			call("wait_for", `{"selector":"#check"}`)
			call("locator_action", `{"op":"click","locator":{"css":"#check"}}`)
			call("wait_for", `{"selector":"#done"}`)
			if !verifiedPasskey.Load() || clicks.Load() != before+1 {
				t.Fatal("signed passkey challenge or click missing")
			}
		})
	}
}
