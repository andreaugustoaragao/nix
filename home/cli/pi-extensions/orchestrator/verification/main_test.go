package main

import "testing"

func TestExpectedResult(t *testing.T) {
	const success = "Model checking completed. No error has been found.\n"
	const failure = "Error: Invariant FreshEvidence is violated.\r\nError: The behavior up to this point is:\r\n"
	for _, tc := range []struct {
		name string
		exit int
		out  string
		want bool
	}{
		{"exact", 12, failure, true},
		{"initial state", 12, "Error: Invariant FreshEvidence is violated by the initial state:\n", true},
		{"wrong exit", 1, failure, false},
		{"different invariant", 12, "Error: Invariant FreshEvidenceExtra is violated.\n", false},
		{"trace only", 12, "Error: Invariant Other is violated.\nState 2: FreshEvidence\n", false},
		{"extra error", 12, failure + "Error: Deadlock reached.\n", false},
		{"conflicting success", 12, failure + success, false},
		{"unexpected pass", 0, success, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := expectedResult(tc.exit, tc.out, "FreshEvidence"); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
	if !expectedResult(0, success, "") || expectedResult(0, failure+success, "") || expectedResult(1, success, "") {
		t.Fatal("fixed model must complete cleanly with exit zero")
	}
}
