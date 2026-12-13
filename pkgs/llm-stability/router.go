package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func (o *options) routerEnv(server string) ([]string, error) {
	if o.router == "" {
		if o.experts != 8 || o.alpha {
			return nil, errors.New("experimental routing requires -router")
		}
		return nil, nil
	}
	if o.hip != "" || o.single || !strings.HasSuffix(server, "-llama-cpp-vulkan-b13171/bin/llama-server") {
		return nil, errors.New("router trial requires dual Vulkan b13171")
	}
	if !slices.Contains([]int{6, 8, 10, 12, 16}, o.experts) {
		return nil, errors.New("unsupported expert count")
	}
	root, err := filepath.EvalSymlinks(o.router)
	if err != nil {
		return nil, err
	}
	if filepath.Dir(root) != "/nix/store" || !strings.HasSuffix(root, "-llama-token-alpha-b13171") {
		return nil, errors.New("expected llama-token-alpha b13171 store output")
	}
	if _, err := os.Stat(root + "/lib/libllama.so.1"); err != nil {
		return nil, err
	}
	o.router = root
	path := root + "/lib:" + filepath.Dir(server)
	if o.feedback != "" {
		path = o.feedback + "/lib:" + path
	}
	env := []string{"--setenv=LD_LIBRARY_PATH=" + path, fmt.Sprintf("--setenv=LLAMA_QWEN4_K=%d", o.experts)}
	if o.alpha {
		env = append(env, "--setenv=LLAMA_QWEN4_ALPHA=1")
	} else {
		env = append(env, "-p", "UnsetEnvironment=LLAMA_QWEN4_ALPHA")
	}
	fmt.Printf("router=%s experts=%d alpha=%t\n", root, o.experts, o.alpha)
	return env, nil
}

var extraTasks = []question{
	{"go-cap", "Go: s:=make([]int,2,4); s[0]=7; a:=append(s,5); b:=append(s,8); b[1]=4. What is a[0]+a[1]+a[2]?", "19"},
	{"go-channel", "Go: c:=make(chan int,2); c<-4; c<-7; close(c); a:=<-c; b:=<-c; d,ok:=<-c. What does fmt.Print(a,b,d,ok) print?", "4 7 0 false"},
	{"python-loop", "Python 3: fs=[lambda n=i: n+i for i in range(4)]. What does sum(f() for f in fs) evaluate to?", "18"},
	{"pt-crase", "Qual alternativa segue a norma-padrão? A: Cheguei à Brasília ontem. B: Refiro-me àquela proposta. C: Começou à chover cedo. D: Voltou à pé. Responda apenas com a letra.", "B"},
	{"pt-agreement", "Assinale a frase correta quanto à concordância verbal. A: Fazem dez anos que saí. B: Houveram três falhas. C: Deve haver problemas. D: Existe várias soluções. Responda só com a letra.", "C"},
	{"pt-money", "Um pedido de R$ 240,00 recebeu desconto de 15% e depois outro de 10% sobre o saldo. O frete de R$ 12,50 foi somado no final. Escreva apenas o total em reais com vírgula decimal, duas casas e sem símbolo.", "196,10"},
	{"pt-logic", "Nem todos os contratos foram assinados. Todos os contratos assinados foram arquivados. Qual conclusão é necessária? A: Nenhum contrato foi arquivado. B: Algum contrato não foi assinado. C: Algum contrato não foi arquivado. D: Todos foram arquivados. Responda só com a letra.", "B"},
	{"tool-time", `Convert 23:45 at UTC-03 on 2026-12-31 to UTC and return a compact JSON object with keys tool then at, tool value schedule and at in YYYY-MM-DDTHH:MMZ format.`, `{"tool":"schedule","at":"2027-01-01T02:45Z"}`},
	{"tool-filter", `Jobs (id,status,ms): (P,ok,9),(S,fail,10),(Q,fail,7),(R,fail,10). Retry failed jobs with ms >= 10. Return compact JSON with keys action then ids, action value retry, ids sorted alphabetically.`, `{"action":"retry","ids":["R","S"]}`},
	{"tool-units", `Convert 1.25 GiB into MiB. Return compact JSON with keys size then unit, using a JSON integer and the unit string MiB.`, `{"size":1280,"unit":"MiB"}`},
	{"bits", "How many binary strings of length 10 have exactly four ones with no two ones adjacent?", "35"},
	{"dice", "Two independent fair six-sided dice are rolled. Given that at least one shows 4, what is the probability that the sum is 9? Return a reduced fraction a/b.", "2/11"},
}
