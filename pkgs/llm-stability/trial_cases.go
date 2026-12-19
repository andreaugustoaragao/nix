package main

import (
	"encoding/base64"
	"fmt"
	"strings"
)

type obj = map[string]any
type task struct {
	group, name, expected string
	req                   obj
	call                  string
}

func msg(role, s string) obj { return obj{"role": role, "content": s} }
func function(name, desc, key string) obj {
	props := obj{}
	required := []string{}
	if key != "" {
		props[key] = obj{"type": "string"}
		required = append(required, key)
	}
	return obj{"type": "function", "function": obj{"name": name, "description": desc, "parameters": obj{"type": "object", "properties": props, "required": required, "additionalProperties": false}}}
}
func trialCases(jpeg []byte) []task {
	var list []task
	add := func(group, name, want string, m ...obj) {
		body := obj{"messages": m, "temperature": 0, "seed": 42, "stream": false, "cache_prompt": false, "max_tokens": 768, "model": "qwen4-35b-a3b-local"}
		if group == "network" {
			body["chat_template_kwargs"] = obj{"enable_thinking": false}
		}
		if group == "archive" {
			body["temperature"] = 0.1
			body["max_tokens"] = 1024
		}
		list = append(list, task{group, name, want, body, ""})
	}
	call := func(name string, tools []obj) { t := &list[len(list)-1]; t.call = name; t.req["tools"] = tools }
	user := func(q string) obj { return msg("user", q) }
	ns := msg("system", "You are a network assistant. Use read-only tools for live queries. Answer from the supplied evidence alone when it is already available. Follow output formatting exactly.")
	ps := msg("system", "You are a private archive assistant. Search only when necessary. Use the supplied data and do not invent facts. Follow the requested answer format exactly.")
	nettools := []obj{function("get_active_alerts", "List currently active alerts.", ""), function("get_device", "Show details of the device by its exact hostname.", "hostname"), function("list_sites", "List monitored sites.", "")}
	tools := []obj{function("find_notes", "Look up a person by full name in stored notes.", "name"), function("get_file", "Read an archived document by its file ID.", "id")}
	add("network", "alerts", "{}", ns, user("Check live alerts now. Use the appropriate tool."))
	call("get_active_alerts", nettools)
	add("archive", "lookup", `{"name":"Hugo Estrela"}`, ps, user("Please look up Hugo Estrela in my notes. Use only the full name in the tool."))
	call("find_notes", tools)
	add("network", "device", `{"hostname":"ap-loft-02"}`, ns, user("Show the live details of ap-loft-02."))
	call("get_device", nettools)
	add("archive", "file", `{"id":"F-7092"}`, ps, user("Open archived file F-7092 to read its contents."))
	call("get_file", tools)
	add("network", "memory", "ap-upstairs", ns, user("Which device triggered the alert?"), msg("assistant", "The device was ap-upstairs. The gateway core-01 was healthy."), user("From our previous turn only, return the affected hostname and nothing else."))
	add("archive", "no-evidence", "UNKNOWN", ps, user("The notes say Hugo Green built a railway. Rita Estrela painted landscapes. Where did Hugo Estrela go to school? Return the school name only or UNKNOWN if the notes do not say."))
	add("network", "latest", "wan-2", ns, user("09:01 wan-1 down; 09:02 wan-2 down; 09:04 wan-1 up; 09:06 wan-3 down; 09:07 wan-3 up. Which link is still down? Return only the link ID."))
	add("archive", "invoice", "1234.50", ps, user("Orçamento de R$ 1.450,00 em 2019. O total efetivamente pago na fatura de 2020 foi R$ 1.234,50. Return only the amount paid as a decimal with a period, two decimal places and no currency symbol."))
	var a, b strings.Builder
	for i := range 85 {
		fmt.Fprintf(&a, "switch-%02d uptime=%dd ports=%d alerts=%d\n", i, 10+i, 8*(1+i%4), i%5)
	}
	for i := range 135 {
		fmt.Fprintf(&b, "Document %03d was filed in %d. Status: reviewed.\n", i, 2010+i%14)
	}
	add("network", "inventory", "switch-19", ns, user(a.String()+"Among devices with 32 ports and 4 alerts, which one has the lowest uptime? Return only the switch ID."))
	add("archive", "filing", "2017", ps, user(b.String()+"Which year was document 091 filed? Return the four-digit year only."))
	add("network", "subnet", "10.20.3.191", ns, user("What is the broadcast address for the subnet containing 10.20.3.142/26? Return the IPv4 address only."))
	add("archive", "revision", "2026-03-08", ps, user("2026-02-10 draft: renewal planned for March 1. 2026-02-18 correction: renewal moved to March 8, 2026. 2026-02-20 note: delivery scheduled March 12. Return only the corrected renewal date in YYYY-MM-DD."))
	for _, q := range questions {
		add("reasoning", q.name, q.answer, user(q.prompt+" Return only the exact final answer without explanation or Markdown."))
	}
	add("vision", "headline", "MEN WALK ON MOON", obj{"role": "user", "content": []obj{
		{"type": "image_url", "image_url": obj{"url": "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpeg)}},
		{"type": "text", "text": "Read only the largest newspaper headline in the image. Reply with those four words in uppercase."},
	}})
	return list
}
