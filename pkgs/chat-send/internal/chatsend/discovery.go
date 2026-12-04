package chatsend

import (
	"fmt"
	"net/url"
	"os"
	"sort"
	"strings"
)

const sidebarScanMarker = "CHAT_SEND_SIDEBAR_SCAN_V1"

const DefaultAccount = "aragao@avaya.com"

const sidebarScanScript = `(() => {
  const marker = "CHAT_SEND_SIDEBAR_SCAN_V1";
  const canon = href => {
    try {
      const u = new URL(href, location.href);
      if (u.origin !== "https://chat.google.com") return null;
      const m = u.pathname.match(/^\/(?:u\/[0-9]+\/)?app\/(chat|space|dm|room)\/([a-zA-Z0-9_-]+)$/);
      if (!m) return null;
      let pathKind = m[1];
      let kind = pathKind === "room" ? "space" : pathKind === "chat" ? "dm" : pathKind;
      const urlKind = kind === "dm" ? "chat" : "space";
      return {kind, id: m[2], url: "https://chat.google.com/app/" + urlKind + "/" + m[2]};
    } catch { return null; }
  };
  const visible = a => {
    if (a.hidden) return false;
    if (a.closest('[hidden], [aria-hidden="true"]')) return false;
    const cs = getComputedStyle(a);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    const r = a.getBoundingClientRect();
    return a.offsetParent !== null || r.width > 0;
  };
  const inNav = a => {
    if (a.closest('main, [role="main"], [role="dialog"], [role="alertdialog"], [role="group"][data-id], [role="textbox"]')) return false;
    const nav = a.closest('nav, [role="navigation"]');
    if (nav && nav !== a && nav.contains(a)) return true;
    const list = a.closest('[role="list"]');
    if (!list || list === a || !list.contains(a)) return false;
    const chatSidebar = list.parentElement?.closest('c-wiz[aria-label="Chat"]');
    return !!chatSidebar && chatSidebar.contains(list);
  };
  const collectEmails = root => {
    const out = new Set();
    const add = v => {
      v = (v || "").trim().toLowerCase();
      if (v.includes("@")) out.add(v);
    };
    for (const attr of ["data-hovercard-id", "data-user-email", "data-email"]) {
      add(root.getAttribute(attr));
    }
    root.querySelectorAll("[data-hovercard-id], [data-user-email], [data-email]").forEach(el => {
      for (const attr of ["data-hovercard-id", "data-user-email", "data-email"]) {
        add(el.getAttribute(attr));
      }
    });
    return [...out];
  };
  const byURL = new Map();
  const upsert = (c, title, emails) => {
    let rec = byURL.get(c.url);
    if (!rec) {
      rec = {url: c.url, title, kind: c.kind, emails: new Set()};
      byURL.set(c.url, rec);
    } else if (!rec.title && title) {
      rec.title = title;
    }
    for (const e of emails) rec.emails.add(e);
  };
  for (const a of document.querySelectorAll('a[href*="/app/"]')) {
    if (!visible(a) || !inNav(a)) continue;
    const c = canon(a.getAttribute("href") || a.href);
    if (!c) continue;
    const title = (a.getAttribute("aria-label") || a.textContent || "").replace(/\s+/g, " ").trim();
    upsert(c, title, collectEmails(a));
  }
  for (const el of document.querySelectorAll('[data-group-id]')) {
    if (!visible(el) || !inNav(el)) continue;
    const gid = (el.getAttribute("data-group-id") || "").trim();
    const gm = gid.match(/^(dm|chat|space|room)\/([a-zA-Z0-9_-]{4,128})$/);
    if (!gm) continue;
    const kind = (gm[1] === "space" || gm[1] === "room") ? "space" : "dm";
    const urlKind = kind === "dm" ? "chat" : "space";
    const c = {kind, id: gm[2], url: "https://chat.google.com/app/" + urlKind + "/" + gm[2]};
    const title = (el.getAttribute("aria-label") || el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    upsert(c, title, collectEmails(el));
  }
  const dms = [];
  const spaces = [];
  for (const rec of byURL.values()) {
    const allEmails = [...rec.emails];
    const entry = {url: rec.url, title: rec.title, kind: rec.kind, peer_count: allEmails.length};
    if (allEmails.length === 1) entry.email = allEmails[0];
    if (rec.kind === "dm") dms.push(entry);
    else spaces.push(entry);
  }
  return {version: 1, marker, dms, spaces};
})()`

type chatTarget struct {
	URL          string `json:"url"`
	Title        string `json:"title"`
	Kind         string `json:"kind"`
	Alias        string `json:"alias,omitempty"`
	Email        string `json:"email,omitempty"`
	PeerCount    int    `json:"peer_count,omitempty"`
	Account      string `json:"-"`
	AccountLabel string `json:"-"`
	PageTitle    string `json:"-"`
	ConfigTitle  string `json:"-"`
}

func effectiveAccount(opts Options) string {
	if a := strings.TrimSpace(opts.Account); a != "" {
		return a
	}
	return DefaultAccount
}

func accountForVerify(opts Options, routeAccount string) string {
	if a := strings.TrimSpace(opts.Account); a != "" {
		return a
	}
	if ra := strings.TrimSpace(routeAccount); ra != "" {
		return ra
	}
	return DefaultAccount
}

func isDMKind(kind string) bool {
	return kind == "dm" || kind == "chat"
}

func kindFromCanonicalURL(canon string) string {
	if strings.HasPrefix(canon, "https://chat.google.com/app/space/") {
		return "space"
	}
	return "dm"
}

func titlesCompatible(configTitle, pageTitle string) bool {
	cfg := strings.TrimSpace(configTitle)
	live := strings.TrimSpace(pageTitle)
	return live == cfg || strings.HasPrefix(live, cfg+" - ")
}

func extractVerifiedAccount(dom map[string]any) (label string, email string, err error) {
	raw, ok := asSlice(dom["accounts"])
	if !ok || len(raw) != 1 {
		return "", "", Stop("account_changed_or_ambiguous")
	}
	label, sok := asString(raw[0])
	if !sok {
		return "", "", Stop("account_changed_or_ambiguous")
	}
	label = NormalizeSpace(label)
	if !strings.HasPrefix(label, "Google Account:") {
		return "", "", Stop("account_changed_or_ambiguous")
	}
	open := strings.LastIndex(label, "(")
	close := strings.LastIndex(label, ")")
	if open < 0 || close != len(label)-1 || close <= open {
		return "", "", Stop("account_changed_or_ambiguous")
	}
	em := strings.ToLower(strings.TrimSpace(label[open+1 : close]))
	if !StrictEmailRe.MatchString(em) {
		return "", "", Stop("account_changed_or_ambiguous")
	}
	return label, em, nil
}

func verifySingleAccount(dom map[string]any, wantEmail string) (string, error) {
	label, em, err := extractVerifiedAccount(dom)
	if err != nil {
		return "", err
	}
	want := strings.ToLower(strings.TrimSpace(wantEmail))
	if want == "" || !StrictEmailRe.MatchString(want) {
		return "", Stop("account_changed_or_ambiguous")
	}
	if em != want {
		return "", Stop("account_changed_or_ambiguous")
	}
	return label, nil
}

func verifyDOMURL(dom map[string]any) error {
	raw, _ := asString(dom["url"])
	u, err := url.Parse(raw)
	if err != nil || u == nil {
		return Stop("unsupported_or_truncated_dom")
	}
	host := strings.ToLower(u.Hostname())
	if host == "accounts.google.com" {
		return Stop("auth_expired")
	}
	if u.Scheme != "https" || host != "chat.google.com" {
		return Stop("unsupported_or_truncated_dom")
	}
	return nil
}

func verifyRouteAccount(route map[string]any, want string) error {
	want = strings.TrimSpace(want)
	if want == "" {
		return nil
	}
	acc, _ := asString(route["account"])
	if !strings.EqualFold(strings.TrimSpace(acc), want) {
		return Stop("account_changed_or_ambiguous")
	}
	return nil
}

func routePeerEmail(route map[string]any) string {
	for _, key := range []string{"peer_email", "recipient_email"} {
		s, ok := asString(route[key])
		if !ok {
			continue
		}
		em := strings.ToLower(strings.TrimSpace(s))
		if StrictEmailRe.MatchString(em) {
			return em
		}
	}
	return ""
}

func dmTitleMatchesEmail(title, want string) bool {
	want = strings.ToLower(strings.TrimSpace(want))
	title = strings.TrimSpace(title)
	if want == "" || title == "" {
		return false
	}
	lt := strings.ToLower(title)
	if lt == want {
		return true
	}
	if strings.Contains(lt, "("+want+")") {
		return true
	}
	for _, tok := range strings.FieldsFunc(lt, func(r rune) bool {
		switch r {
		case ' ', '(', ')', ',', '-', '\t', ':', ';':
			return true
		}
		return false
	}) {
		if tok == want {
			return true
		}
	}
	return false
}

func dmMatchesPeer(t chatTarget, want string) bool {
	if !isDMKind(t.Kind) {
		return false
	}
	want = strings.ToLower(strings.TrimSpace(want))
	if t.PeerCount > 1 {
		return false
	}
	if t.Email == "" || !strings.EqualFold(t.Email, want) {
		return false
	}
	return true
}

type discoverySession struct {
	browser *Browser
	task    string
	finish  bool
}

func newDiscoverySession(runner BrowserRunner, probeJS string) *discoverySession {
	rec := map[string]any{"label": "chat-send:discovery"}
	return &discoverySession{
		browser: &Browser{
			Record:  rec,
			Persist: func() error { return nil },
			Runner:  runner,
			ProbeJS: probeJS,
		},
	}
}

func (s *discoverySession) start(url string) error {
	start, err := s.browser.Call([]string{"start", "accounts", "--label", "chat-send:discovery", "--url", url}, nil, "")
	if err != nil {
		return err
	}
	tid, tok := asString(start["task"])
	if !tok || tid == "" {
		return Stop("invalid_task_start_response")
	}
	s.task = tid
	s.browser.Record["task"] = tid
	if pages, ok := asMap(start["pages"]); ok {
		s.browser.Record["pages"] = pages
	}
	if _, err := s.browser.Call([]string{"resume", tid}, nil, ""); err != nil {
		return err
	}
	return nil
}

func (s *discoverySession) navigate(url string) error {
	if _, err := s.browser.Action("navigate", "", map[string]any{"url": url}); err != nil {
		return err
	}
	return nil
}

func (s *discoverySession) probe() (map[string]any, error) {
	return s.browser.Probe()
}

func (s *discoverySession) scanSidebar() (map[string]any, error) {
	res, err := s.browser.Action("evaluate", "", map[string]any{"expression": sidebarScanScript})
	if err != nil {
		return nil, err
	}
	val, ok := asMap(res["value"])
	if !ok {
		return nil, Stop("unsupported_or_truncated_dom")
	}
	if val["marker"] != sidebarScanMarker {
		return nil, Stop("unsupported_or_truncated_dom")
	}
	return val, nil
}

func (s *discoverySession) close() error {
	if s.finish || s.task == "" {
		return nil
	}
	s.finish = true
	_, err := s.browser.Call([]string{"finish", s.task}, nil, "")
	return err
}

func withDiscoveryBrowser(opts Options, fn func(*discoverySession) (map[string]any, error)) (map[string]any, error) {
	run := func() (map[string]any, error) {
		runner := opts.Runner
		if runner == nil {
			runner = ExecBrowserRunner{}
		}
		sess := newDiscoverySession(runner, opts.ProbeJS)
		defer func() { _ = sess.close() }()
		return fn(sess)
	}
	if opts.Runner != nil && opts.LockDir == "" {
		return run()
	}
	var out map[string]any
	err := WithAccountsLock(opts.LockDir, func() error {
		var inner error
		out, inner = run()
		return inner
	})
	return out, err
}

func mergeRouteAliases(path string, account string, targets []chatTarget) []chatTarget {
	if _, err := os.Stat(path); err != nil {
		return targets
	}
	cfg, err := ReadJSON(path, true)
	if err != nil {
		return targets
	}
	ver, _ := asInt64(cfg["version"])
	routes, ok := asMap(cfg["routes"])
	if ver != 1 || !ok {
		return targets
	}
	byURL := make(map[string]int, len(targets))
	for i, t := range targets {
		byURL[t.URL] = i
	}
	for alias, raw := range routes {
		route, rok := asMap(raw)
		if !rok {
			continue
		}
		if account != "" {
			routeAccount, _ := asString(route["account"])
			if !strings.EqualFold(strings.TrimSpace(routeAccount), account) {
				continue
			}
		}
		rawURL, _ := asString(route["url"])
		title, _ := asString(route["title"])
		canon, ok := CanonicalChatURL(rawURL)
		if !ok {
			continue
		}
		kind := kindFromCanonicalURL(canon)
		if idx, exists := byURL[canon]; exists {
			targets[idx].Alias = alias
			if targets[idx].Title == "" {
				targets[idx].Title = title
			}
			continue
		}
		entry := chatTarget{URL: canon, Title: title, Kind: kind, Alias: alias}
		targets = append(targets, entry)
		byURL[canon] = len(targets) - 1
	}
	sort.Slice(targets, func(i, j int) bool {
		if targets[i].Kind != targets[j].Kind {
			return targets[i].Kind < targets[j].Kind
		}
		ai, aj := targets[i].Alias, targets[j].Alias
		if ai == "" {
			ai = targets[i].Title
		}
		if aj == "" {
			aj = targets[j].Title
		}
		return strings.ToLower(ai) < strings.ToLower(aj)
	})
	return targets
}

func targetsFromSidebar(scan map[string]any) []chatTarget {
	var out []chatTarget
	for _, key := range []string{"dms", "spaces"} {
		raw, ok := asSlice(scan[key])
		if !ok {
			continue
		}
		kind := "dm"
		if key == "spaces" {
			kind = "space"
		}
		for _, item := range raw {
			m, mok := asMap(item)
			if !mok {
				continue
			}
			url, _ := asString(m["url"])
			title, _ := asString(m["title"])
			email, _ := asString(m["email"])
			peerCount := 0
			if pc, ok := asInt64(m["peer_count"]); ok {
				peerCount = int(pc)
			}
			canon, ok := CanonicalChatURL(url)
			if !ok {
				continue
			}
			if email != "" {
				email = strings.ToLower(strings.TrimSpace(email))
			}
			out = append(out, chatTarget{URL: canon, Title: title, Kind: kind, Email: email, PeerCount: peerCount})
		}
	}
	return out
}

func ListTargets(opts Options) map[string]any {
	res, err := withDiscoveryBrowser(opts, func(sess *discoverySession) (map[string]any, error) {
		if err := sess.start("https://chat.google.com/app/home"); err != nil {
			return nil, err
		}
		dom, err := sess.probe()
		if err != nil {
			return nil, err
		}
		if err := verifyDOMURL(dom); err != nil {
			return nil, err
		}
		acct := effectiveAccount(opts)
		accountLabel, err := verifySingleAccount(dom, acct)
		if err != nil {
			return nil, err
		}
		scan, err := sess.scanSidebar()
		if err != nil {
			return nil, err
		}
		targets := targetsFromSidebar(scan)
		targets = mergeRouteAliases(opts.RoutesFile, effectiveAccount(opts), targets)
		return map[string]any{
			"outcome":       "ok",
			"reason":        "targets_listed",
			"account":       acct,
			"account_label": accountLabel,
			"targets":       targetsToMaps(targets),
		}, nil
	})
	return discoveryResult(res, err)
}

func loadAllRoutes(path string) (map[string]map[string]any, error) {
	cfg, err := ReadJSON(path, true)
	if err != nil {
		return nil, err
	}
	ver, _ := asInt64(cfg["version"])
	routes, ok := asMap(cfg["routes"])
	if ver != 1 || !ok {
		return nil, Stop("invalid_routes")
	}
	out := make(map[string]map[string]any, len(routes))
	for alias, raw := range routes {
		route, rok := asMap(raw)
		if !rok {
			continue
		}
		out[alias] = route
	}
	return out, nil
}

func matchLiveTargets(targets []chatTarget, pred func(chatTarget) bool) []chatTarget {
	var out []chatTarget
	for _, t := range targets {
		if pred(t) {
			out = append(out, t)
		}
	}
	return out
}

func resolveDMTarget(opts Options, sess *discoverySession, live []chatTarget) (chatTarget, error) {
	input := strings.TrimSpace(opts.DM)
	email := input
	if !StrictEmailRe.MatchString(input) {
		var err error
		email, err = ResolvePerson(input, opts.VaultRoot)
		if err != nil {
			return chatTarget{}, err
		}
	}
	email = strings.ToLower(email)
	acct := effectiveAccount(opts)
	var routes map[string]map[string]any
	if _, statErr := os.Stat(opts.RoutesFile); statErr == nil {
		routes, _ = loadAllRoutes(opts.RoutesFile)
	}
	if routes != nil {
		var routeMatches []chatTarget
		for alias, route := range routes {
			routeAccount, _ := asString(route["account"])
			if !strings.EqualFold(strings.TrimSpace(routeAccount), acct) {
				continue
			}
			kind, _ := asString(route["kind"])
			if kind == "group" {
				continue
			}
			peer := routePeerEmail(route)
			if peer == "" || !strings.EqualFold(peer, email) {
				continue
			}
			url, _ := asString(route["url"])
			canon, ok := CanonicalChatURL(url)
			if !ok || !strings.HasPrefix(canon, "https://chat.google.com/app/chat/") {
				continue
			}
			routeMatches = append(routeMatches, chatTarget{
				URL:         canon,
				Title:       stringVal(route["title"]),
				ConfigTitle: stringVal(route["title"]),
				Kind:        "dm",
				Alias:       alias,
				Email:       peer,
				Account:     stringVal(route["account"]),
			})
		}
		if len(routeMatches) == 1 {
			rm := routeMatches[0]
			for _, lt := range live {
				if SameChatConversation(lt.URL, rm.URL) && (lt.Kind == "space" || lt.PeerCount > 1 || (lt.Email != "" && !strings.EqualFold(lt.Email, email))) {
					return chatTarget{}, Stop("target_ambiguous")
				}
				if dmMatchesPeer(lt, email) && !SameChatConversation(lt.URL, rm.URL) {
					return chatTarget{}, Stop("target_ambiguous")
				}
			}
			return rm, nil
		}
		if len(routeMatches) > 1 {
			return chatTarget{}, Stop("target_ambiguous")
		}
	}
	liveMatches := matchLiveTargets(live, func(t chatTarget) bool {
		return dmMatchesPeer(t, email)
	})
	if len(liveMatches) == 0 {
		return chatTarget{}, Stop("target_not_found")
	}
	if len(liveMatches) > 1 {
		return chatTarget{}, Stop("target_ambiguous")
	}
	chosen := liveMatches[0]
	for _, lt := range live {
		if SameChatConversation(lt.URL, chosen.URL) && (lt.Kind == "space" || lt.PeerCount > 1) {
			return chatTarget{}, Stop("target_ambiguous")
		}
	}
	return chosen, nil
}

func resolveSpaceTarget(opts Options, sess *discoverySession, live []chatTarget) (chatTarget, error) {
	input := strings.TrimSpace(opts.Space)
	if input == "" {
		return chatTarget{}, Stop("target_not_found")
	}
	if strings.Contains(input, "chat.google.com") || strings.HasPrefix(input, "/app/") {
		raw := input
		if !strings.HasPrefix(raw, "http") {
			raw = "https://chat.google.com" + raw
		}
		canon, ok := CanonicalChatURL(raw)
		if !ok || !strings.HasPrefix(canon, "https://chat.google.com/app/space/") {
			return chatTarget{}, Stop("target_not_found")
		}
		urlOpts := opts
		urlOpts.URL = canon
		urlOpts.Space = ""
		target, err := resolveURLTarget(urlOpts, sess, live)
		if err != nil {
			return chatTarget{}, err
		}
		if target.Kind != "space" {
			return chatTarget{}, Stop("target_not_found")
		}
		return target, nil
	}
	wantName := strings.TrimSpace(input)
	var exact []chatTarget
	for _, t := range live {
		if t.Kind != "space" {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(t.Title), wantName) {
			exact = append(exact, t)
		}
	}
	if len(exact) == 1 {
		urlOpts := opts
		urlOpts.URL = exact[0].URL
		urlOpts.Space = ""
		target, err := resolveURLTarget(urlOpts, sess, live)
		if err != nil {
			return chatTarget{}, err
		}
		if target.Kind != "space" {
			return chatTarget{}, Stop("target_not_found")
		}
		if target.ConfigTitle == "" && exact[0].Title != "" {
			target.Title = exact[0].Title
		}
		return target, nil
	}
	if len(exact) > 1 {
		return chatTarget{}, Stop("target_ambiguous")
	}
	return chatTarget{}, Stop("target_not_found")
}

func routeAudienceKind(route map[string]any, rawURL string) string {
	if rk, rok := asString(route["kind"]); rok {
		switch strings.ToLower(strings.TrimSpace(rk)) {
		case "group", "space":
			return "space"
		case "dm", "chat":
			return "dm"
		}
	}
	if canon, ok := CanonicalChatURL(rawURL); ok {
		return kindFromCanonicalURL(canon)
	}
	return kindFromCanonicalURL(rawURL)
}

func resolveRouteTarget(opts Options) (chatTarget, error) {
	route, err := RouteConfig(opts.RoutesFile, opts.Route)
	if err != nil {
		return chatTarget{}, err
	}
	url, _ := asString(route["url"])
	canon, ok := CanonicalChatURL(url)
	if !ok {
		return chatTarget{}, Stop("target_not_found")
	}
	if err := verifyRouteAccount(route, effectiveAccount(opts)); err != nil {
		return chatTarget{}, err
	}
	kind := routeAudienceKind(route, canon)
	peer := routePeerEmail(route)
	if kind == "space" {
		peer = ""
	}
	return chatTarget{
		URL:          canon,
		Title:        stringVal(route["title"]),
		ConfigTitle:  stringVal(route["title"]),
		Kind:         kind,
		Alias:        opts.Route,
		Email:        peer,
		Account:      stringVal(route["account"]),
		AccountLabel: stringVal(route["account_label"]),
	}, nil
}

func resolveURLTarget(opts Options, sess *discoverySession, live []chatTarget) (chatTarget, error) {
	input := strings.TrimSpace(opts.URL)
	if input == "" {
		return chatTarget{}, Stop("target_not_found")
	}
	canon, ok := CanonicalChatURL(input)
	if !ok {
		return chatTarget{}, Stop("target_not_found")
	}
	kind := kindFromCanonicalURL(canon)
	if kind != "dm" && kind != "space" {
		return chatTarget{}, Stop("target_not_found")
	}
	acct := effectiveAccount(opts)
	target := chatTarget{URL: canon, Kind: kind, Account: acct}
	var configKind string
	// Use shared routeAudienceKind across alias, URL, and dispatch paths.
	if _, statErr := os.Stat(opts.RoutesFile); statErr == nil {
		if routes, rerr := loadAllRoutes(opts.RoutesFile); rerr == nil {
			var matchedAliases []string
			matchedCanon := make(map[string]string)
			for alias, route := range routes {
				routeAccount, _ := asString(route["account"])
				if !strings.EqualFold(strings.TrimSpace(routeAccount), acct) {
					continue
				}
				rURL, _ := asString(route["url"])
				rCanon, rok := CanonicalChatURL(rURL)
				if !rok || !SameChatConversation(rCanon, canon) {
					continue
				}
				matchedAliases = append(matchedAliases, alias)
				matchedCanon[alias] = rCanon
			}
			sort.Strings(matchedAliases)
			if len(matchedAliases) == 1 {
				alias := matchedAliases[0]
				route := routes[alias]
				target.Alias = alias
				target.Title = stringVal(route["title"])
				target.ConfigTitle = stringVal(route["title"])
				target.Email = routePeerEmail(route)
				target.AccountLabel = stringVal(route["account_label"])
				configKind = routeAudienceKind(route, matchedCanon[alias])
				target.Kind = configKind
			} else if len(matchedAliases) > 1 {
				var commonTitle string
				for i, alias := range matchedAliases {
					route := routes[alias]
					tTitle := strings.TrimSpace(stringVal(route["title"]))
					tKind := routeAudienceKind(route, matchedCanon[alias])
					if i == 0 {
						commonTitle = tTitle
						configKind = tKind
					} else if tTitle != commonTitle || tKind != configKind {
						return chatTarget{}, Stop("target_ambiguous")
					}
				}
				target.Kind = configKind
				if commonTitle != "" {
					target.Title = commonTitle
					target.ConfigTitle = commonTitle
				}
			}
		}
	}
	var matchedEmails []string
	sidebarHasSpace := false
	sidebarHasSinglePeerDM := false
	for _, lt := range live {
		if !SameChatConversation(lt.URL, canon) {
			continue
		}
		if lt.Kind == "space" {
			sidebarHasSpace = true
			if configKind == "dm" {
				return chatTarget{}, Stop("target_ambiguous")
			}
			target.Kind = "space"
		} else if lt.PeerCount == 1 && lt.Email != "" {
			sidebarHasSinglePeerDM = true
		}
		if lt.Email != "" {
			matchedEmails = append(matchedEmails, lt.Email)
		}
		if lt.PeerCount > target.PeerCount {
			target.PeerCount = lt.PeerCount
		}
	}
	if configKind == "dm" && target.PeerCount > 1 {
		return chatTarget{}, Stop("target_ambiguous")
	}
	// Reconcile target.Email after landing-page target.Kind is finalized below.
	if err := sess.navigate(canon); err != nil {
		return chatTarget{}, err
	}
	dom, err := sess.probe()
	if err != nil {
		return chatTarget{}, err
	}
	if err := verifyDOMURL(dom); err != nil {
		return chatTarget{}, err
	}
	if lbl, err := verifySingleAccount(dom, acct); err != nil {
		return chatTarget{}, err
	} else if target.AccountLabel == "" {
		target.AccountLabel = lbl
	}
	pageURL, _ := asString(dom["url"])
	canonPage, ok := CanonicalChatURL(pageURL)
	if !ok || !SameChatConversation(canonPage, canon) {
		return chatTarget{}, Stop("target_not_found")
	}
	if strings.HasPrefix(canonPage, "https://chat.google.com/app/space/") {
		if configKind == "dm" || (target.ConfigTitle != "" && isDMKind(target.Kind)) {
			return chatTarget{}, Stop("target_not_found")
		}
		target.Kind = "space"
	} else if configKind == "" && !sidebarHasSpace {
		if target.PeerCount > 1 {
			return chatTarget{}, Stop("target_ambiguous")
		}
		// Cross-prefix /app/space/ -> /app/chat/ redirect with neither configured nor sidebar evidence is ambiguous.
		if kind == "space" && !sidebarHasSinglePeerDM {
			return chatTarget{}, Stop("target_ambiguous")
		}
		target.Kind = "dm"
	}
	if target.Kind == "space" {
		target.Email = ""
	} else if target.Email == "" && len(matchedEmails) == 1 {
		target.Email = matchedEmails[0]
	}
	target.URL = canonPage
	liveTitle, _ := asString(dom["title"])
	liveTitle = strings.TrimSpace(liveTitle)
	target.PageTitle = liveTitle
	if target.ConfigTitle != "" && (liveTitle == "" || !titlesCompatible(target.ConfigTitle, liveTitle)) {
		return chatTarget{}, Stop("route_or_title_changed")
	}
	if target.ConfigTitle == "" {
		target.Title = liveTitle
	}
	return target, nil
}

func countTargetSelectors(opts Options) int {
	n := 0
	if opts.Route != "" {
		n++
	}
	if opts.DM != "" {
		n++
	}
	if opts.Space != "" {
		n++
	}
	if opts.URL != "" {
		n++
	}
	return n
}

func ResolveTarget(opts Options) map[string]any {
	res, err := withDiscoveryBrowser(opts, func(sess *discoverySession) (map[string]any, error) {
		switch countTargetSelectors(opts) {
		case 0:
			return nil, Stop("target_not_found")
		case 1:
		default:
			return nil, Stop("route_dm_space_mutually_exclusive")
		}
		if err := sess.start("https://chat.google.com/app/home"); err != nil {
			return nil, err
		}
		dom, err := sess.probe()
		if err != nil {
			return nil, err
		}
		if err := verifyDOMURL(dom); err != nil {
			return nil, err
		}
		acct := effectiveAccount(opts)
		accountLabel, err := verifySingleAccount(dom, acct)
		if err != nil {
			return nil, err
		}
		scan, err := sess.scanSidebar()
		if err != nil {
			return nil, err
		}
		live := targetsFromSidebar(scan)

		var target chatTarget
		switch {
		case opts.Route != "":
			target, err = resolveRouteTarget(opts)
		case opts.DM != "":
			target, err = resolveDMTarget(opts, sess, live)
		case opts.Space != "":
			target, err = resolveSpaceTarget(opts, sess, live)
		case opts.URL != "":
			target, err = resolveURLTarget(opts, sess, live)
		}
		if err != nil {
			return nil, err
		}
		if target.AccountLabel == "" {
			target.AccountLabel = accountLabel
		}
		if opts.URL == "" && opts.Space == "" && (isDMKind(target.Kind) || target.Kind == "space") {
			if err := sess.navigate(target.URL); err != nil {
				return nil, err
			}
			page, err := sess.probe()
			if err != nil {
				return nil, err
			}
			if err := verifyDOMURL(page); err != nil {
				return nil, err
			}
			if lbl, err := verifySingleAccount(page, acct); err != nil {
				return nil, err
			} else if target.AccountLabel == "" {
				target.AccountLabel = lbl
			}
			pageURL, _ := asString(page["url"])
			canon, ok := CanonicalChatURL(pageURL)
			if !ok || !AudienceMatchesLandingURL(target.Kind, target.URL, canon) {
				return nil, Stop("target_not_found")
			}
			target.URL = canon
			liveTitle, _ := asString(page["title"])
			liveTitle = strings.TrimSpace(liveTitle)
			target.PageTitle = liveTitle
			if target.ConfigTitle != "" && (liveTitle == "" || !titlesCompatible(target.ConfigTitle, liveTitle)) {
				return nil, Stop("route_or_title_changed")
			}
		}
		return map[string]any{
			"outcome":       "ok",
			"reason":        "target_resolved",
			"account":       acct,
			"account_label": target.AccountLabel,
			"target":        targetToMap(target),
		}, nil
	})
	return discoveryResult(res, err)
}

func clampLimit(limit int) int {
	if limit <= 0 {
		return 20
	}
	if limit > 50 {
		return 50
	}
	return limit
}

func recentMessages(dom map[string]any, limit int) []any {
	msgs, ok := asSlice(dom["messages"])
	if !ok || len(msgs) == 0 {
		return []any{}
	}
	if len(msgs) <= limit {
		out := make([]any, len(msgs))
		copy(out, msgs)
		return out
	}
	out := make([]any, limit)
	copy(out, msgs[len(msgs)-limit:])
	return out
}

func ReadRecent(opts Options) map[string]any {
	res, err := withDiscoveryBrowser(opts, func(sess *discoverySession) (map[string]any, error) {
		if countTargetSelectors(opts) != 1 {
			return nil, Stop("route_dm_space_mutually_exclusive")
		}
		if err := sess.start("https://chat.google.com/app/home"); err != nil {
			return nil, err
		}
		home, err := sess.probe()
		if err != nil {
			return nil, err
		}
		if err := verifyDOMURL(home); err != nil {
			return nil, err
		}
		acct := effectiveAccount(opts)
		accountLabel, err := verifySingleAccount(home, acct)
		if err != nil {
			return nil, err
		}
		scan, err := sess.scanSidebar()
		if err != nil {
			return nil, err
		}
		live := targetsFromSidebar(scan)

		var target chatTarget
		switch {
		case opts.Route != "":
			target, err = resolveRouteTarget(opts)
		case opts.DM != "":
			target, err = resolveDMTarget(opts, sess, live)
		case opts.Space != "":
			target, err = resolveSpaceTarget(opts, sess, live)
		case opts.URL != "":
			target, err = resolveURLTarget(opts, sess, live)
		default:
			return nil, Stop("target_not_found")
		}
		if err != nil {
			return nil, err
		}
		if opts.URL == "" && opts.Space == "" {
			if err := sess.navigate(target.URL); err != nil {
				return nil, err
			}
		}
		dom, err := sess.probe()
		if err != nil {
			return nil, err
		}
		if err := verifyDOMURL(dom); err != nil {
			return nil, err
		}
		if _, err := verifySingleAccount(dom, acct); err != nil {
			return nil, err
		}
		pageURL, _ := asString(dom["url"])
		canon, ok := CanonicalChatURL(pageURL)
		if !ok || !AudienceMatchesLandingURL(target.Kind, target.URL, canon) {
			return nil, Stop("target_not_found")
		}
		target.URL = canon
		title, _ := asString(dom["title"])
		if target.Title != "" {
			okTitle := title == target.Title || strings.HasPrefix(title, target.Title+" - ")
			if !okTitle {
				return nil, Stop("target_not_found")
			}
		} else if title != "" {
			target.Title = title
		}
		target.PageTitle = title
		if target.AccountLabel == "" {
			target.AccountLabel = accountLabel
		}
		outAcct := acct
		if opts.Route != "" && strings.TrimSpace(opts.Account) == "" && target.Account != "" {
			outAcct = target.Account
		}
		limit := clampLimit(opts.Limit)
		return map[string]any{
			"outcome":       "ok",
			"reason":        "recent_read",
			"account":       outAcct,
			"account_label": target.AccountLabel,
			"target":        targetToMap(target),
			"url":      canon,
			"title":    title,
			"messages": recentMessages(dom, limit),
			"limit":    limit,
		}, nil
	})
	return discoveryResult(res, err)
}

func targetToRoute(target chatTarget, account string) map[string]any {
	label := strings.TrimSpace(target.AccountLabel)
	if label == "" {
		label = fmt.Sprintf("Google Account: (%s)", account)
	}
	routeTitle := strings.TrimSpace(target.PageTitle)
	if routeTitle == "" {
		routeTitle = target.Title
	}
	kind := "dm"
	if target.Kind == "space" {
		kind = "group"
	}
	out := map[string]any{
		"url":           target.URL,
		"title":         routeTitle,
		"account":       account,
		"account_label": label,
		"kind":          kind,
	}
	if target.Email != "" {
		out["peer_email"] = target.Email
	}
	return out
}

func targetToMap(t chatTarget) map[string]any {
	out := map[string]any{
		"url":   t.URL,
		"title": t.Title,
		"kind":  t.Kind,
	}
	if t.Alias != "" {
		out["alias"] = t.Alias
	}
	if t.Email != "" {
		out["email"] = t.Email
	}
	if t.PageTitle != "" {
		out["page_title"] = t.PageTitle
	}
	if t.PeerCount > 0 {
		out["peer_count"] = t.PeerCount
	}
	return out
}

func targetsToMaps(in []chatTarget) []any {
	out := make([]any, len(in))
	for i, t := range in {
		out[i] = targetToMap(t)
	}
	return out
}

func mapToTarget(m map[string]any) chatTarget {
	url, _ := asString(m["url"])
	title, _ := asString(m["title"])
	kind, _ := asString(m["kind"])
	alias, _ := asString(m["alias"])
	email, _ := asString(m["email"])
	pageTitle, _ := asString(m["page_title"])
	if pageTitle == "" {
		pageTitle = title
	}
	return chatTarget{URL: url, Title: title, Kind: kind, Alias: alias, Email: email, PageTitle: pageTitle}
}

func discoveryAlias(target chatTarget) string {
	if target.Alias != "" && TokenRe.MatchString(target.Alias) {
		return target.Alias
	}
	key, err := LegacyRouteAliasKey(target.URL)
	if err != nil {
		return "auto"
	}
	if len(key) > 12 {
		key = key[:12]
	}
	return "d" + key
}

func resolveRouteForSend(opts Options) (alias string, route map[string]any, err error) {
	if opts.DM == "" && opts.Space == "" && opts.URL == "" {
		if opts.Route == "" {
			return "", nil, Stop("route_and_message_required")
		}
		route, err = RouteConfig(opts.RoutesFile, opts.Route)
		if err != nil {
			return "", nil, err
		}
		if opts.Account != "" {
			if err := verifyRouteAccount(route, opts.Account); err != nil {
				return "", nil, err
			}
		}
		return opts.Route, route, nil
	}
	if countTargetSelectors(opts) != 1 {
		return "", nil, Stop("route_dm_space_mutually_exclusive")
	}
	res := ResolveTarget(opts)
	outcome, _ := asString(res["outcome"])
	if outcome != "ok" {
		reason, _ := asString(res["reason"])
		if reason == "" {
			reason = "target_not_found"
		}
		return "", nil, Stop(reason)
	}
	raw, ok := asMap(res["target"])
	if !ok {
		return "", nil, Stop("target_not_found")
	}
	target := mapToTarget(raw)
	if target.URL == "" || target.Title == "" {
		return "", nil, Stop("target_not_found")
	}
	if lbl, ok := asString(res["account_label"]); ok && lbl != "" {
		target.AccountLabel = lbl
	}
	alias = discoveryAlias(target)
	route = targetToRoute(target, accountForVerify(opts, target.Account))
	return alias, route, nil
}

func discoveryResult(res map[string]any, err error) map[string]any {
	if err != nil {
		outcome, reason := fmtErr(err)
		return map[string]any{"outcome": outcome, "reason": reason}
	}
	if res == nil {
		return map[string]any{"outcome": "failed", "reason": "internal_or_storage_error"}
	}
	return res
}

func stringVal(v any) string {
	s, _ := asString(v)
	return s
}

func discoveryOnlyOptions(opts Options) bool {
	switch opts.Mode {
	case "list-targets", "resolve-target", "read-recent":
		return true
	default:
		return false
	}
}

func discoveryForbidden(opts Options) error {
	if opts.Operation != "" && !discoveryOnlyOptions(opts) {
		return nil
	}
	if discoveryOnlyOptions(opts) {
		if opts.Message != "" || opts.Send || len(opts.Attach) > 0 {
			return Stop("discovery_requires_clean_flags")
		}
	}
	return nil
}