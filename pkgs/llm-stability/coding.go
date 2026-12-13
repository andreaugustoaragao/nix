package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"strconv"
	"strings"
)

// Both reference and generated expressions run in the same small interpreter.
// No imports, selectors, memory access, loops or arbitrary calls.
func evalInt(e ast.Expr, x, y int) (int, bool) {
	switch v := e.(type) {
	case *ast.ParenExpr:
		return evalInt(v.X, x, y)
	case *ast.Ident:
		if v.Name == "x" {
			return x, true
		}
		if v.Name == "y" {
			return y, true
		}
	case *ast.BasicLit:
		n, err := strconv.ParseInt(v.Value, 0, 32)
		return int(n), v.Kind == token.INT && err == nil
	case *ast.UnaryExpr:
		a, ok := evalInt(v.X, x, y)
		switch v.Op {
		case token.ADD:
			return a, ok
		case token.SUB:
			return -a, ok
		case token.XOR:
			return ^a, ok
		}
	case *ast.CallExpr:
		f, ok := v.Fun.(*ast.Ident)
		if !ok || len(v.Args) < 2 || v.Ellipsis.IsValid() || f.Name != "min" && f.Name != "max" {
			return 0, false
		}
		a, ok := evalInt(v.Args[0], x, y)
		if !ok {
			return 0, false
		}
		for _, arg := range v.Args[1:] {
			b, valid := evalInt(arg, x, y)
			if !valid {
				return 0, false
			}
			if f.Name == "max" {
				a = max(a, b)
			} else {
				a = min(a, b)
			}
		}
		return a, true
	case *ast.BinaryExpr:
		a, ok := evalInt(v.X, x, y)
		b, valid := evalInt(v.Y, x, y)
		if !ok || !valid {
			return 0, false
		}
		switch v.Op {
		case token.ADD:
			return a + b, true
		case token.SUB:
			return a - b, true
		case token.MUL:
			return a * b, true
		case token.QUO:
			if b != 0 {
				return a / b, true
			}
		case token.REM:
			if b != 0 {
				return a % b, true
			}
		case token.AND:
			return a & b, true
		case token.AND_NOT:
			return a &^ b, true
		case token.OR:
			return a | b, true
		case token.XOR:
			return a ^ b, true
		case token.SHL:
			if b >= 0 {
				return a << b, true
			}
		case token.SHR:
			if b >= 0 {
				return a >> b, true
			}
		}
	}
	return 0, false
}

func codePass(answer, ref string) bool {
	if len(answer) > 512 || strings.Contains(answer, "/*") || strings.Contains(answer, "//") {
		return false
	}
	got, err := parser.ParseExpr(answer)
	if err != nil {
		return false
	}
	want, err := parser.ParseExpr(ref)
	if err != nil {
		return false
	}
	for _, x := range []int{0, 1, 2, 3, 4, 7, 8, 9, 10, 15, 16, 17, 23, 31, 42, 63, 64, 99, 100, 127, 128, 193, 254, 255} {
		for _, y := range []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 15, 16} {
			a, ok := evalInt(got, x, y)
			b, valid := evalInt(want, x, y)
			if !ok || !valid || a != b {
				return false
			}
		}
	}
	return true
}

const challenges = `round x up to a multiple of y|(x+y-1)/y*y
round x down to a multiple of y|x/y*y
ceiling of the ratio x over y|(x+y-1)/y
smallest multiple of y strictly greater than x|(x/y+1)*y
distance from x to the closest multiple of y|min(x%y,y-x%y)
units to add to x to reach a multiple of y, zero if already aligned|(y-x%y)%y
round x/y to nearest integer, halves up|(2*x+y)/(2*y)
floor of the mean of x and y|(x+y)/2
absolute difference of x and y|max(x,y)-min(x,y)
median of x,y,10|max(min(x,y),min(max(x,y),10))
clamp x to [y,3*y]|min(max(x,y),3*y)
amount x exceeds y, lower bounded by zero|max(x-y,0)
remaining capacity after adding x items into 3 bins of y each, never negative|max(3*y-x,0)
total cost of x items if first y cost 5 each then 3 each|3*x+2*min(x,y)
number of inclusive integers from y through x, zero if empty|max(x-y+1,0)
sum of integers 0 through x|x*(x+1)/2
sum of y consecutive integers starting at x|y*(2*x+y-1)/2
number of unordered pairs of distinct items from x items|x*(x-1)/2
number of y-wide windows with stride 1 in x items|max(0,x-y+1)
number of y-wide windows with stride 3 in x items|max(0,x-y+3)/3
zero-based last page index for x records and page size y, -1 for empty|(x+y-1)/y-1
1-based column of zero-based item x in y-column grid|x%y+1
index y steps before position x in a 256-slot ring|(x+256-y)%256
ones digit of x in decimal|x%10
sum of the decimal digits of x|x/100+x/10%10+x%10
reverse three decimal digits of zero-padded x as integer|x%10*100+x/10%10*10+x/100
number of complete hours in x minutes plus y minutes|(x+y)/60
seconds field (0 through 59) of a stopwatch after x times y seconds|x*y%60
set bit y (zero based) of x|x|(1<<y)
clear bit y (zero based) of x|x &^ (1<<y)
toggle bit y (zero based) of x|x^(1<<y)
value 0 or 1 of bit y of x, zero based|(x>>y)&1
lowest y bits of x as integer|x&((1<<y)-1)
clear the lowest y bits of x|x>>y<<y
mask with exactly y low bits set|(1<<y)-1
isolate lowest set bit of x as a mask, zero for x=0|x&-x
clear lowest set bit of x, zero for x=0|x&(x-1)
swap high and low nibbles of byte x|(x&15)<<4+x>>4
rotate byte x left one bit, keep result in byte range|(x<<1)&255+x>>7
reverse order of the lowest three bits of x, discard others|(x&1)<<2+(x&2)+(x>>2&1)
pack x as high byte and y as low byte of 16-bit integer|x<<8+y
invert all eight bits of x returning a byte value|x^255
saturating unsigned byte sum of x and y|min(255,x+y)
product of x and y modulo 256|x*y&255
1 if x is odd and y even else 0|x&1&(y^1)
count of even positive integers up to and including x|x/2
number of positive integers <= x divisible by y but not by 2*y|x/y-x/(2*y)
area of rectangle with sides x,y after removing a one unit border inside all edges, zero if no interior|max(x-2,0)*max(y-2,0)
number of full y by y squares in an axis aligned x by x grid, no overlaps|(x/y)*(x/y)
total length of overlap between half-open intervals [0,x) and [y,y+10)|max(0,min(x,y+10)-y)`
