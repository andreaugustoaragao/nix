package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"time"
)

const reasoningSet = `A clock loses 3 minutes per real hour. It starts at noon. What HH:MM does it show after 7 real hours (24-hour clock)?|18:39
Two pumps fill a tank in 6 and 12 hours independently. Together how many hours?|4
A train 135 m long at 54 km/h passes a 165 m platform in how many seconds?|20
A cyclist rides equal distances at 12 and 24 km/h. Average km/h?|16
A price rises by 25 percent and then falls by 20 percent to 96. Original price?|96
A jar contains 5 red and 3 blue balls. Draw two without replacement. Probability of different colors as reduced a/b?|15/28
Two fair dice are rolled. Probability of a sum of 8 as reduced a/b?|5/36
How many distinct permutations of BANANA exist?|60
How many 4-digit positive integers use digits 0,1,2,3 exactly once each?|18
How many diagonals does a convex 13-gon have?|65
A cube is painted on all faces then cut into 125 identical cubes. How many have exactly one painted face?|54
How many rectangles including squares in a grid of 3 rows by 4 columns of cells?|60
What is the perpendicular distance from (3,4) to the origin?|5
A right triangle has legs 9 and 12. Radius of its incircle?|3
A circle's circumference is 18π. What is its area divided by π?|81
Integer sides 4,7,z form a nondegenerate triangle. How many possible z?|7
Sum of interior angles of a simple octagon in degrees?|1080
A square has diagonal length 10. Area?|50
What is the smallest positive number divisible by 12,18 and 20?|180
Greatest common divisor of 391 and 299?|23
How many trailing zeroes in 125 factorial?|31
Smallest prime divisor of 221?|13
Last digit of 3 to the 101st power?|3
Remainder of 12345 divided by 37?|24
Sum of the first 25 positive odd integers?|625
Sum of all roots of x² - 11x + 18 = 0?|11
If x+y=12 and xy=20, find x²+y².|104
If 2^x times 8^2 equals 1024, find x.|4
Find x if 3(x-2)=2(x+7).|20
A geometric progression starts 3,6,12. Sum of first 8 terms?|765
In a class of 42, 27 study French, 21 study Latin and 6 neither. How many study both?|12
A family has 4 daughters who all have the same 2 brothers and no other siblings. How many children?|6
Ada is twice Ben's age. In 6 years their ages will sum to 48. Ada's current age?|24
If yesterday was Thursday, what weekday will it be 100 days from today? English name.|Sunday
2024-02-27 plus 5 days, YYYY-MM-DD?|2024-03-03
A 24-hour clock reads 21:35. Add 4 hours and 49 minutes. HH:MM?|02:24
Seven people each shake hands once with every other person. Total handshakes?|21
How many ways to seat 6 distinct people around a circular table up to rotation only?|120
Number of subsets of a 7-element set containing a specified element?|64
How many five-bit strings contain exactly two ones?|10
In a knockout tournament with 73 teams, one eliminated each match, how many matches to name one winner?|72
All flims are blons. No blons are quips. Can any flim be a quip? yes/no|no
Some cats are black. All black things are quiet. Must all cats be quiet? yes/no|no
P implies Q. Q is false. Is P true or false?|false
Alice finishes before Bo, Cy after Dee, Dee after Bo. Who is third?|Dee
Sort by ascending value and concatenate labels: A=3/7 B=4/9 C=2/5.|CAB
If the mean of 5 numbers is 18 and one 26 is removed, new mean?|16
Median of 3,11,7,4,9,21?|8
How many integers between 1 and 300 inclusive are divisible by 4 or 6?|100
A snail climbs 4 m in the day and slips 1 m each night. On which day does it first reach 25 m?|8`

const portugueseSet = `Qual é o plural de cidadão?|cidadãos
Plural de guarda-chuva?|guarda-chuvas
Plural de pão?|pães
Plural de qualquer?|quaisquer
Plural de alemão?|alemães
Feminino de réu?|ré
Feminino de ator?|atriz
Antônimo de temporário entre permanente e passageiro?|permanente
Sinônimo de adiar entre antecipar e postergar?|postergar
Qual significa corrigir, ratificar ou retificar?|retificar
Qual significa intervalo de tempo, duração ou altura?|duração
Qual é o coletivo de lobos, alcateia ou cardume?|alcateia
Qual é o coletivo de peixes, manada ou cardume?|cardume
Qual é a sílaba tônica de café?|fé
Quantas sílabas tem a palavra brasileiro?|4
Corrija apenas a acentuação de lampada.|lâmpada
Corrija apenas a acentuação de ideia segundo o acordo ortográfico vigente no Brasil.|ideia
Escreva por extenso o número 17 em português brasileiro.|dezessete
Como se escreve 600 por extenso no masculino?|seiscentos
Qual é o ordinal masculino de 9 por extenso?|nono
Complete com há ou a: Moro aqui ___ cinco anos.|há
Complete com há ou a: Viajo daqui ___ três dias.|a
Complete com mas ou mais: Queria ir, ___ choveu.|mas
Complete com mau ou mal: Ele dormiu ___.|mal
Complete com mau ou mal: Ele teve um ___ dia.|mau
Complete com onde ou aonde: ___ você mora?|onde
Complete com sessão ou seção: A ___ de cinema acabou.|sessão
Complete com conserto ou concerto: O violino precisa de ___.|conserto
Complete com por que ou porque: Fiquei em casa ___ choveu.|porque
Complete com a ou à: Entreguei o relatório ___ diretora da empresa.|à
Complete com tem ou têm: Os alunos ___ dúvidas.|têm
Complete com vem ou vêm: Meus pais ___ de longe.|vêm
Complete com faz ou fazem: ___ duas horas que espero.|faz
Complete com houve ou houveram: Ontem ___ muitas reclamações.|houve
Complete com meio ou meia: Ela ficou ___ cansada.|meio
Complete com menos ou menas: Hoje há ___ pessoas.|menos
Conjugue trazer na primeira pessoa singular do pretérito perfeito do indicativo.|trouxe
Conjugue ver na primeira pessoa singular do futuro do subjuntivo.|vir
Conjugue pôr na terceira pessoa singular do pretérito perfeito do indicativo.|pôs
Qual é o infinitivo de soubemos?|saber
Na frase Ana comprou flores, qual é o objeto direto?|flores
Na frase Chegaram os convidados, qual é o núcleo do sujeito?|convidados
No trecho ela correu rapidamente, qual é o advérbio?|rapidamente
Qual é a última palavra em ordem alfabética entre mala, mapa, maca e mata?|mata
Qual mês vem dois meses depois de novembro?|janeiro
Se hoje é terça-feira, que dia da semana será daqui a nove dias?|quinta-feira
Paguei R$ 50 por três cafés de R$ 8 e um pão de R$ 7. Quanto recebi de troco em reais inteiros?|19
Um produto de 80 reais ficou 15% mais caro. Novo preço em reais inteiros?|92
Uma viagem começou às 23h40 e terminou às 01h15 do dia seguinte. Quantos minutos durou?|95
Qual é a sigla do estado brasileiro cuja capital é Curitiba?|PR`

// Operation, id and integer quantity. Only simulated calls are scored.
const toolSet = `Add two dozen pens to inventory.|receive|pen|24
Ship half of the 18 blue mugs on hand.|ship|blue-mug|9
Hold three boxes of 8 pencils for pickup.|reserve|pencil|24
Set actual stock of books to 6 shelves of 7.|recount|book|42
Cancel the hold on 5 pairs of socks, counted in pairs.|release|socks|5
Ship the remaining cables from a lot of 40 after 13 already sent.|ship|cable|27
Free all 3 reserved packs of batteries, 4 units per pack.|release|battery|12
Record an incoming delivery of 20 red mugs minus 2 rejected.|receive|red-mug|18
Correct pen stock to 0 after physical count.|recount|pen|0
Set aside 25 percent of 80 books.|reserve|book|20
Reserve a dozen cables plus one.|reserve|cable|13
Send two thirds of 90 pencils to the customer.|ship|pencil|60
Undo reservations on 7 red mugs and another 2 red mugs.|release|red-mug|9
Take in 3 shipments of 19 books each.|receive|book|57
Replace recorded battery quantity with 17, ignoring old value 42.|recount|battery|17
A customer cancels 4 of their 10 reserved pens.|release|pen|4
Physical count is 4 crates of 11 blue mugs plus 3 loose.|recount|blue-mug|47
Book in 5 dozen pencils.|receive|pencil|60
Fulfill an order of 8 books, keeping the other 12 here.|ship|book|8
Hold 3 batteries per device for 7 devices.|reserve|battery|21
Receba no estoque quinze canetas.|receive|pen|15
Envie duas dúzias de livros.|ship|book|24
Reserve a metade de 64 cabos.|reserve|cable|32
Cancele a reserva de nove lápis.|release|pencil|9
Corrija o saldo físico para onze canecas vermelhas.|recount|red-mug|11
Receba quatro caixas com seis pilhas cada.|receive|battery|24
Separe para retirada cinco canecas azuis.|reserve|blue-mug|5
Despache três pacotes com sete canetas cada.|ship|pen|21
Libere a reserva de dois pares de meias, em pares.|release|socks|2
Atualize a contagem física para cem livros.|recount|book|100
Of 10 books on hold, unreserve all except 3.|release|book|7
Receive only the blue mugs from a delivery of 12 blue and 8 red mugs.|receive|blue-mug|12
Ship the red mugs only, 4 large and 5 small.|ship|red-mug|9
Correct total cables to 5 fewer than 30.|recount|cable|25
Hold enough pens for 11 teams of two people, one each.|reserve|pen|22
Inventory check found 2 gross of pencils. Record the actual count.|recount|pencil|288
Send out 16 individual socks, counted as matching pairs.|ship|socks|8
Set aside 2 red mugs for each of 6 customers.|reserve|red-mug|12
Cancel half of 16 blue mug reservations.|release|blue-mug|8
New delivery of one hundred and one cables arrived.|receive|cable|101
Only receive the short cables from 21 total cables including 8 long ones.|receive|cable|13
Unreserve 75% of the 40 held batteries.|release|battery|30
Ship one battery per unit for a batch of 14, plus 2 spares total.|ship|battery|16
Update sock stock to 30 pairs after audit, counted in pairs.|recount|socks|30
Reserve one pair of socks per person for 13 people.|reserve|socks|13
Set aside books for 4 groups of 8, one per group.|reserve|book|4
Stocktake found 9 pens in each of 9 drawers. Record total.|recount|pen|81
Release the reservations for cables numbered 5 through 12 inclusive.|release|cable|8
Receive 3 pairs of socks plus 6 more pairs, counted in pairs.|receive|socks|9
Dispatch pencils for desks 8 through 19 inclusive, two per desk.|ship|pencil|24`

func toolsSchema() []any {
	var out []any
	for _, s := range []string{"receive:add incoming goods", "ship:dispatch goods", "reserve:hold for pickup", "release:cancel a reservation", "recount:replace quantity after audit"} {
		name, desc, _ := strings.Cut(s, ":")
		params := map[string]any{
			"type": "object", "required": []string{"sku", "qty"}, "additionalProperties": false,
			"properties": map[string]any{
				"qty": map[string]string{"type": "integer"},
				"sku": map[string]any{"type": "string", "enum": strings.Fields("pen pencil cable battery socks book red-mug blue-mug")},
			},
		}
		out = append(out, map[string]any{"type": "function", "function": map[string]any{
			"name": name, "description": desc, "parameters": params,
		}})
	}
	return out
}

type call struct {
	Function struct{ Name, Arguments string }
}

func toolPass(calls []call, ref string) bool {
	parts := strings.Split(ref, "|")
	if len(parts) != 3 || len(calls) != 1 || calls[0].Function.Name != parts[0] {
		return false
	}
	var got, want any
	expected := fmt.Appendf(nil, `{"sku":%q,"qty":%s}`, parts[1], parts[2])
	return json.Unmarshal([]byte(calls[0].Function.Arguments), &got) == nil &&
		json.Unmarshal(expected, &want) == nil && reflect.DeepEqual(got, want)
}

func holdout() []question {
	var qs []question
	for _, g := range []struct{ name, src, prefix string }{
		{"code", challenges, "Return only a Go integer expression for the following, using int variables x (0..255), y (1..16), integer literals, arithmetic or bitwise operators, parentheses and min/max only. No Markdown. Compute "},
		{"math", reasoningSet, "Only the answer, digits for integers, no units or Markdown. "},
		{"pt", portugueseSet, "Responda só com a palavra ou expressão pedida, sem pontuação final. Use algarismos para quantidades. "},
		{"tool", toolSet, "Make exactly one inventory tool call. Count socks in pairs. "},
	} {
		for i, line := range strings.Split(g.src, "\n") {
			p, a, _ := strings.Cut(line, "|")
			qs = append(qs, question{fmt.Sprintf("%s-%02d", g.name, i+1), g.prefix + p, a})
		}
	}
	return qs
}

type score struct {
	ID      string
	Pass    bool
	Tokens  int
	Seconds float64
	Stop    string
	Final   string `json:",omitempty"`
}

func runHoldout(ctx context.Context, c *http.Client, results *[]score, direct bool) error {
	fmt.Printf("holdout thinking=%t\n", !direct)
	for _, q := range holdout() {
		body := map[string]any{
			"model": "qwen4-35b-a3b-local", "temperature": 0, "seed": 42,
			"max_tokens": 2048, "cache_prompt": false,
			"chat_template_kwargs": map[string]any{"enable_thinking": true, "reasoning_effort": "high"},
			"messages":             []any{map[string]string{"role": "user", "content": q.prompt}},
		}
		if direct {
			body["chat_template_kwargs"] = map[string]bool{"enable_thinking": false}
		}
		group, _, _ := strings.Cut(q.name, "-")
		if group == "tool" {
			body["tools"] = toolsSchema()
		}
		var r struct {
			Choices []struct {
				Message struct {
					Content string
					Calls   []call `json:"tool_calls"`
				}
				Stop string `json:"finish_reason"`
			}
			Usage struct {
				Tokens int `json:"completion_tokens"`
			}
		}
		start := time.Now()
		if err := request(ctx, c, "/v1/chat/completions", body, &r); err != nil {
			return fmt.Errorf("%s: %w", q.name, err)
		}
		elapsed := time.Since(start).Seconds()
		if len(r.Choices) != 1 || r.Usage.Tokens <= 0 {
			return fmt.Errorf("invalid reply for %s", q.name)
		}
		ch := r.Choices[0]
		answer := strings.TrimSpace(ch.Message.Content)
		ok := strings.EqualFold(answer, q.answer)
		switch group {
		case "code":
			ok = codePass(answer, q.answer)
		case "tool":
			ok = toolPass(ch.Message.Calls, q.answer)
			b, _ := json.Marshal(ch.Message.Calls)
			answer = string(b)
		}
		ok = ok && (ch.Stop == "stop" || group == "tool" && ch.Stop == "tool_calls")
		if ok || len(answer) > 256 {
			answer = ""
		}
		s := score{q.name, ok, r.Usage.Tokens, elapsed, ch.Stop, answer}
		*results = append(*results, s)
		b, _ := json.Marshal(s)
		fmt.Println(string(b))
	}
	return nil
}
