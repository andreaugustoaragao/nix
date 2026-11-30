package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os/exec"
	"reflect"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

var uuid = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
var denied = errors.New("request denied")
var backendError = errors.New("Bitwarden operation failed; check vault state before retrying")

// Only these fields cross the agent boundary, including on failure.
type request struct {
	Op           string
	ID           string
	Name         string
	Username     *string
	PasswordMode string
}
type summary struct{ ID, Name string }
type receipt struct {
	OK    bool      `json:"ok"`
	ID    string    `json:"id,omitempty"`
	Items []summary `json:"items,omitempty"`
	Error string    `json:"error,omitempty"`
}

type bitwarden struct {
	path, home, data, session, caCert string
	ctx                               context.Context
}

func (b bitwarden) run(input []byte, args ...string) ([]byte, error) {
	parent := b.ctx
	if parent == nil {
		parent = context.Background()
	}
	ctx, cancel := context.WithTimeout(parent, 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, b.path, args...)
	cmd.Dir = b.home
	cmd.Env = []string{"HOME=" + b.home, "BITWARDENCLI_APPDATA_DIR=" + b.data, "BW_SESSION=" + b.session, "BW_NOINTERACTION=true", "PATH=/run/current-system/sw/bin:/usr/bin:/bin"}
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stderr = io.Discard
	if b.caCert != "" {
		cmd.Env = append(cmd.Env, "NODE_EXTRA_CA_CERTS="+b.caCert, "SSL_CERT_FILE="+b.caCert)
	}
	out, err := cmd.Output()
	if err != nil {
		clear(out)
		return nil, backendError
	}
	return out, nil
}

type object map[string]any

func str(m object, k string) string { v, _ := m[k].(string); return v }

type vault struct {
	enrolledID string
	folder     string
	run        func([]byte, ...string) ([]byte, error)
	confirm    func(string) bool
	prompt     func(string) (string, error)
}

func plain(s string) bool {
	if len(s) > 240 || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if !unicode.IsPrint(r) {
			return false
		}
	}
	return true
}
func (r request) valid() bool {
	if !plain(r.Name) || (r.Name != "" && strings.TrimSpace(r.Name) == "") || (r.Username != nil && !plain(*r.Username)) {
		return false
	}
	switch r.Op {
	case "search", "trash-list":
		return r.ID == "" && r.Username == nil && r.PasswordMode == ""
	case "create":
		return r.ID == "" && strings.TrimSpace(r.Name) != "" && (r.PasswordMode == "generate" || r.PasswordMode == "private")
	case "update":
		return uuid.MatchString(r.ID) && (r.Name != "" || r.Username != nil || r.PasswordMode != "") && (r.PasswordMode == "" || r.PasswordMode == "generate" || r.PasswordMode == "private")
	case "trash", "restore", "ssh":
		return uuid.MatchString(r.ID) && r.Name == "" && r.Username == nil && r.PasswordMode == ""
	}
	return false
}
func (v vault) items(trash bool) ([]object, error) {
	args := []string{"list", "items", "--folderid", v.folder}
	if trash {
		args = append(args, "--trash")
	}
	data, err := v.run(nil, args...)
	defer clear(data)
	if err != nil {
		return nil, err
	}
	var rows []object
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err = dec.Decode(&rows); err != nil {
		return nil, backendError
	}
	out := make([]object, 0, len(rows))
	for _, m := range rows {
		if flag, exists := m["reprompt"]; exists && flag != json.Number("0") {
			continue
		}
		// Do not rely on the CLI combining filters as an intersection.
		if m["type"] == json.Number("1") && m["folderId"] == v.folder && m["organizationId"] == nil && uuid.MatchString(str(m, "id")) && (str(m, "deletedDate") != "") == trash {
			out = append(out, m)
		}
	}
	return out, nil
}
func (v vault) handle(r request, login func(object) error) (receipt, error) {
	if !r.valid() || r.Op == "ssh" && login == nil {
		return receipt{}, denied
	}
	if _, err := v.run(nil, "sync"); err != nil {
		return receipt{}, err
	}
	var item object
	if r.Op != "create" {
		rows, err := v.items(r.Op == "restore" || r.Op == "trash-list")
		if err != nil {
			return receipt{}, err
		}
		if r.Op == "search" || r.Op == "trash-list" {
			result := receipt{OK: true}
			for _, m := range rows {
				name := str(m, "name")
				if plain(name) && strings.Contains(strings.ToLower(name), strings.ToLower(r.Name)) {
					result.Items = append(result.Items, summary{str(m, "id"), name})
				}
			}
			return result, nil
		}
		for _, m := range rows {
			if str(m, "id") == r.ID {
				item = m
				break
			}
		}
		if item == nil {
			return receipt{}, denied
		}
	}
	// Quote all untrusted text in operator prompts. Include the immutable item ID.
	description := fmt.Sprintf("%s item %q %s", r.Op, str(item, "name"), r.ID)
	if item != nil {
		fields, _ := item["login"].(map[string]any)
		description += fmt.Sprintf(" current username=%q", str(fields, "username"))
		// Show an origin for disambiguation without URI credentials, path or query.
		uris, _ := fields["uris"].([]any)
		for _, entry := range uris {
			m, _ := entry.(map[string]any)
			u, e := url.Parse(str(m, "uri"))
			if e == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" {
				description += fmt.Sprintf(" saved origin=%q", u.Scheme+"://"+u.Host)
				break
			}
		}
		if r.ID == v.enrolledID {
			description += " (enrolled SSH credential)"
		}
	}
	if r.Name != "" {
		description += fmt.Sprintf(" name=%q", r.Name)
	}
	if r.Username != nil {
		description += fmt.Sprintf(" username=%q", *r.Username)
	}
	if r.PasswordMode != "" {
		description += " password=" + r.PasswordMode
	}
	if !v.confirm(description) {
		return receipt{}, denied
	}
	var password string
	switch r.PasswordMode {
	case "private":
		entered, err := v.prompt(description)
		if err != nil || entered == "" {
			return receipt{}, denied
		}
		password = entered
	case "generate":
		buf := make([]byte, 30)
		rand.Read(buf)
		password = base64.RawURLEncoding.EncodeToString(buf)
		clear(buf)
	}
	if item != nil {
		// A human may take minutes to approve. Recheck scope and contents
		// before using a record fetched before that approval.
		if _, err := v.run(nil, "sync"); err != nil {
			return receipt{}, err
		}
		fresh, err := v.items(r.Op == "restore")
		if err != nil {
			return receipt{}, err
		}
		unchanged := false
		for _, m := range fresh {
			if str(m, "id") == r.ID && reflect.DeepEqual(m, item) {
				unchanged = true
				break
			}
		}
		if !unchanged {
			return receipt{}, errors.New("item changed while waiting for approval")
		}
	}
	if r.Op == "ssh" {
		if err := login(item); err != nil {
			return receipt{}, err
		}
		return receipt{OK: true, ID: r.ID}, nil
	}
	if r.Op == "trash" || r.Op == "restore" {
		verb := "delete"
		if r.Op == "restore" {
			verb = "restore"
		}
		_, err := v.run(nil, verb, "item", r.ID)
		if err != nil {
			return receipt{}, err
		}
		return receipt{OK: true, ID: r.ID}, nil
	}
	if r.Op == "create" {
		item = object{"type": 1, "folderId": v.folder, "login": map[string]any{}}
	}
	fields, ok := item["login"].(map[string]any)
	if !ok {
		return receipt{}, backendError
	}
	if r.Name != "" {
		item["name"] = r.Name
	}
	if r.Username != nil {
		fields["username"] = *r.Username
	}
	if password != "" {
		fields["password"] = password
	}
	data, err := json.Marshal(item)
	defer clear(data)
	if err != nil {
		return receipt{}, backendError
	}
	args := []string{"create", "item"}
	if r.Op == "update" {
		args = []string{"edit", "item", r.ID}
	}
	// bw accepts base64 JSON on stdin. Never put it in argv or expose CLI output.
	payload := base64.StdEncoding.AppendEncode(nil, data)
	defer clear(payload)
	out, err := v.run(payload, args...)
	defer clear(out)
	if err != nil {
		return receipt{}, err
	}
	var saved struct{ ID string }
	if json.Unmarshal(out, &saved) != nil || !uuid.MatchString(saved.ID) || (r.Op == "update" && saved.ID != r.ID) {
		return receipt{}, backendError
	}
	return receipt{OK: true, ID: saved.ID}, nil
}
