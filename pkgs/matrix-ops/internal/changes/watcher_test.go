package changes

import "testing"

func TestTekaSystemQueryExcludesConnectionSMBNoise(t *testing.T) {
	for _, q := range changeQueries {
		if q.Name != "teka-system" {
			continue
		}
		if !containsAll(q.LogQL, `device="teka"`, `service!="Connection"`, "Hyper Backup", "Snapshot Replication") {
			t.Fatalf("unexpected teka-system LogQL: %s", q.LogQL)
		}
		if containsAny(q.LogQL, "|backup", "backup)") {
			t.Fatalf("teka-system LogQL must not match bare backup: %s", q.LogQL)
		}
		return
	}
	t.Fatal("missing teka-system change query")
}

func TestOPNsenseAndNixosQueriesExcludeRoutineChatter(t *testing.T) {
	byName := make(map[string]string, len(changeQueries))
	for _, q := range changeQueries {
		byName[q.Name] = q.LogQL
	}

	opn, ok := byName["opnsense-config"]
	if !ok {
		t.Fatal("missing opnsense-config query")
	}
	if containsAny(opn, "|reconfigure", "|backup", "|reload") || !containsAny(opn, "config\\.xml", "configuration changed") {
		t.Fatalf("opnsense-config LogQL still matches routine chatter or misses config changes: %s", opn)
	}
	if !containsAll(opn, "audit-export", "pkg audit", "check_reload_status") {
		t.Fatalf("opnsense-config LogQL missing negative filters: %s", opn)
	}

	nix, ok := byName["nixos-upgrade"]
	if !ok {
		t.Fatal("missing nixos-upgrade query")
	}
	if containsAny(nix, "activating", "Succeeded", "Finished") || !containsAny(nix, "Failed", "rollback") {
		t.Fatalf("nixos-upgrade LogQL should match failures/rollbacks only: %s", nix)
	}
}

func containsAll(s string, subs ...string) bool {
	for _, sub := range subs {
		if !containsAny(s, sub) {
			return false
		}
	}
	return true
}

func containsAny(s string, subs ...string) bool {
	for _, sub := range subs {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
	}
	return false
}
