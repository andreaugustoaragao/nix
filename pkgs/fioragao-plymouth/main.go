package main

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"log"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
)

type glyph struct {
	w, h   int
	alpha  []float64
	height []float64
	nx     []float64
	ny     []float64
	nz     []float64
	shadow []float64
	x0, y0 float64
}

func loadGlyph(font string, letter rune) (*glyph, error) {
	cmd := exec.Command("magick", "-background", "none", "-fill", "white", "-font", font,
		"-pointsize", "165", "label:"+string(letter), "-trim", "+repage", "PNG32:-")
	cmd.Stderr = os.Stderr
	mask, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	img, err := png.Decode(bytes.NewReader(mask))
	if err != nil {
		return nil, err
	}
	b := img.Bounds()
	pad := 24
	w := b.Dx() + 2*pad
	h := b.Dy() + 2*pad
	alpha := make([]float64, w*h)
	for y := range b.Dy() {
		for x := range b.Dx() {
			_, _, _, a := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
			alpha[(y+pad)*w+(x+pad)] = float64(a) / 65535.0
		}
	}

	// Exact 2D squared Euclidean distance transform (Felzenszwalb & Huttenlocher)
	// Measure from pixels with at least 45% coverage to the nearest outside pixel.
	const inf = 1e12
	fgrid := make([]float64, w*h)
	for i, a := range alpha {
		if a >= 0.45 {
			fgrid[i] = inf
		} else {
			fgrid[i] = 0
		}
	}
	dt1d := func(src []float64, n, stride, offset int, dst []float64) {
		v := make([]int, n)
		z := make([]float64, n+1)
		k := 0
		v[0] = 0
		z[0] = -inf
		z[1] = inf
		for q := 1; q < n; q++ {
			fq := src[offset+q*stride]
			var s float64
			for {
				r := v[k]
				fr := src[offset+r*stride]
				s = ((fq + float64(q*q)) - (fr + float64(r*r))) / float64(2*q-2*r)
				if s > z[k] {
					break
				}
				k--
			}
			k++
			v[k] = q
			z[k] = s
			z[k+1] = inf
		}
		k = 0
		for q := range n {
			for z[k+1] < float64(q) {
				k++
			}
			r := v[k]
			d := float64(q - r)
			dst[offset+q*stride] = d*d + src[offset+r*stride]
		}
	}
	tmp := make([]float64, w*h)
	for x := range w {
		dt1d(fgrid, h, w, x, tmp)
	}
	dist2 := make([]float64, w*h)
	for y := range h {
		dt1d(tmp, w, 1, y*w, dist2)
	}

	// Build sculpted rounded-chisel bevel heightmap
	const bevelR = 13.0
	rawH := make([]float64, w*h)
	for i, d2 := range dist2 {
		if alpha[i] <= 0.01 {
			continue
		}
		d := math.Sqrt(d2)
		if d >= bevelR {
			rawH[i] = 1.0 + 0.08*math.Min((d-bevelR)/22.0, 1.0)
		} else {
			t := d / bevelR
			rawH[i] = math.Sqrt(math.Max(0, 1.0-(1.0-t)*(1.0-t)))
		}
		rawH[i] *= math.Min(1.0, alpha[i]*1.35)
	}

	// Two 3x3 smoothing passes for silky bevel chamfers
	smH := make([]float64, w*h)
	for range 2 {
		for y := 1; y < h-1; y++ {
			for x := 1; x < w-1; x++ {
				sum := 0.0
				for dy := -1; dy <= 1; dy++ {
					for dx := -1; dx <= 1; dx++ {
						wt := 1.0
						if dx == 0 && dy == 0 {
							wt = 4.0
						} else if dx == 0 || dy == 0 {
							wt = 2.0
						}
						sum += wt * rawH[(y+dy)*w+(x+dx)]
					}
				}
				smH[y*w+x] = sum / 16.0
			}
		}
		rawH, smH = smH, rawH
	}

	// Compute surface normals
	nx := make([]float64, w*h)
	ny := make([]float64, w*h)
	nz := make([]float64, w*h)
	const strength = 5.2
	for y := 1; y < h-1; y++ {
		for x := 1; x < w-1; x++ {
			idx := y*w + x
			gx := (rawH[idx+1] - rawH[idx-1]) * 0.5 * strength
			gy := (rawH[idx+w] - rawH[idx-w]) * 0.5 * strength
			vx, vy, vz := -gx, -gy, 1.0
			inv := 1.0 / math.Sqrt(vx*vx+vy*vy+vz*vz)
			nx[idx] = vx * inv
			ny[idx] = vy * inv
			nz[idx] = vz * inv
		}
	}

	// Blur glyph coverage for the cast shadow.
	blur1 := make([]float64, w*h)
	blur2 := make([]float64, w*h)
	rad := 8
	kern := make([]float64, 2*rad+1)
	ksum := 0.0
	for k := -rad; k <= rad; k++ {
		v := math.Exp(-float64(k*k) / (2.0 * 3.4 * 3.4))
		kern[k+rad] = v
		ksum += v
	}
	for i := range kern {
		kern[i] /= ksum
	}
	for y := range h {
		for x := range w {
			s := 0.0
			for k := -rad; k <= rad; k++ {
				xx := x + k
				if xx >= 0 && xx < w {
					s += alpha[y*w+xx] * kern[k+rad]
				}
			}
			blur1[y*w+x] = s
		}
	}
	for y := range h {
		for x := range w {
			s := 0.0
			for k := -rad; k <= rad; k++ {
				yy := y + k
				if yy >= 0 && yy < h {
					s += blur1[yy*w+x] * kern[k+rad]
				}
			}
			blur2[y*w+x] = s
		}
	}

	return &glyph{
		w: w, h: h, alpha: alpha, height: rawH,
		nx: nx, ny: ny, nz: nz, shadow: blur2,
	}, nil
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func blendPixel(dst *image.NRGBA, x, y int, r, g, b, a float64) {
	if a <= 0.001 || x < 0 || y < 0 || x >= dst.Bounds().Dx() || y >= dst.Bounds().Dy() {
		return
	}
	a = clamp01(a)
	off := dst.PixOffset(x, y)
	dr := float64(dst.Pix[off+0]) / 255.0
	dg := float64(dst.Pix[off+1]) / 255.0
	db := float64(dst.Pix[off+2]) / 255.0
	da := float64(dst.Pix[off+3]) / 255.0

	outA := a + da*(1.0-a)
	if outA <= 1e-6 {
		return
	}
	outR := (r*a + dr*da*(1.0-a)) / outA
	outG := (g*a + dg*da*(1.0-a)) / outA
	outB := (b*a + db*da*(1.0-a)) / outA

	dst.Pix[off+0] = uint8(clamp01(outR)*255.0 + 0.5)
	dst.Pix[off+1] = uint8(clamp01(outG)*255.0 + 0.5)
	dst.Pix[off+2] = uint8(clamp01(outB)*255.0 + 0.5)
	dst.Pix[off+3] = uint8(clamp01(outA)*255.0 + 0.5)
}

type brandSpec struct {
	word      string
	baseTop   [3]float64
	baseDelta [3]float64
	glintTint [3]float64
	liftTint  [3]float64
	barPulse  [3]float64
}

var brands = map[string]brandSpec{
	"fioragao": {
		word:      "FIORAGAO",
		baseTop:   [3]float64{0.92, 0.85, 0.68},
		baseDelta: [3]float64{0.10, 0.13, 0.16},
		glintTint: [3]float64{0.98, 0.80, 0.38},
		liftTint:  [3]float64{0.98, 0.74, 0.18},
		// Subtle #504945 recessed groove -> bright #fabd2f gold pulse
		barPulse: [3]float64{0.67, 0.46, -0.09},
	},
	"avaya": {
		word: "AVAYA",
		// Warm pearl-ivory with official Avaya Red (#DA291C) undertone deepening on lower bevels
		baseTop:   [3]float64{0.93, 0.78, 0.74},
		baseDelta: [3]float64{0.08, 0.22, 0.24},
		glintTint: [3]float64{0.96, 0.26, 0.20},
		liftTint:  [3]float64{0.855, 0.161, 0.110},
		// Subtle #504945 recessed groove -> official Avaya Red (#DA291C) pulse
		barPulse: [3]float64{0.545, -0.119, -0.160},
	},
}

func main() {
	if len(os.Args) < 3 || len(os.Args) > 4 {
		log.Fatalf("usage: %s FONT OUTPUT_DIRECTORY [BRAND]", filepath.Base(os.Args[0]))
	}
	brandName := "fioragao"
	if len(os.Args) == 4 {
		brandName = os.Args[3]
	}
	spec, ok := brands[brandName]
	if !ok {
		log.Fatalf("unknown brand %q", brandName)
	}
	if err := generate(os.Args[1], os.Args[2], spec); err != nil {
		log.Fatal(err)
	}
}

func generate(font, outDir string, brand brandSpec) error {
	word := brand.word
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}
	glyphs := make([]*glyph, len(word))
	spacing := 26.0
	totalW := 0.0
	for i, letter := range word {
		g, err := loadGlyph(font, letter)
		if err != nil {
			return fmt.Errorf("load glyph %c: %w", letter, err)
		}
		glyphs[i] = g
		gw := float64(g.w - 48)
		totalW += gw
		if i > 0 {
			totalW += spacing
		}
	}

	const canvasW = 1120
	const canvasH = 290
	// Place glyphs centered horizontally, optical center at y = 118
	curX := (float64(canvasW) - totalW) / 2.0
	for _, g := range glyphs {
		gw := float64(g.w - 48)
		gh := float64(g.h - 48)
		g.x0 = curX - 24.0
		g.y0 = 118.0 - gh/2.0 - 24.0
		curX += gw + spacing
	}

	const nFrames = 60
	var wg sync.WaitGroup
	sem := make(chan struct{}, min(8, runtime.GOMAXPROCS(0)))
	var firstErr error
	var fail sync.Once

	for frame := range nFrames {
		wg.Add(1)
		go func(frame int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			t := float64(frame) / float64(nFrames) // 0..1
			img := image.NewNRGBA(image.Rect(0, 0, canvasW, canvasH))

			// Animated key light direction + sweeping diagonal glint across the wordmark
			lightAngle := -2.35 + 0.30*math.Sin(2*math.Pi*t)
			lx := math.Cos(lightAngle) * 0.72
			ly := math.Sin(lightAngle) * 0.72
			lz := 0.56
			ln := math.Sqrt(lx*lx + ly*ly + lz*lz)
			lx, ly, lz = lx/ln, ly/ln, lz/ln

			// Half-vector for Blinn-Phong specular (view = (0,0,1))
			hx, hy, hz := lx, ly, lz+1.0
			hn := math.Sqrt(hx*hx + hy*hy + hz*hz)
			hx, hy, hz = hx/hn, hy/hn, hz/hn

			// Sweeping specular sheen coordinate across canvas X (with wrap buffer)
			sweepX := -180.0 + t*float64(canvasW+360)

			// Cast shadows float separately from the letter faces.
			for i, g := range glyphs {
				phase := 2 * math.Pi * (t - float64(i)*0.11)
				dy := 8.0 * math.Sin(phase)
				shOffX := 6.0
				shOffY := 8.0 + 0.35*dy
				gx0 := int(math.Round(g.x0 + shOffX))
				gy0 := int(math.Round(g.y0 + shOffY))
				// Lift weakens shadow opacity slightly
				shOpacity := 0.78 - 0.08*math.Sin(phase)
				for y := range g.h {
					for x := range g.w {
						s := g.shadow[y*g.w+x]
						if s > 0.005 {
							blendPixel(img, gx0+x, gy0+y, 0.05, 0.05, 0.05, s*shOpacity)
						}
					}
				}
			}

			// 2) Draw 3D embossed letter faces
			for i, g := range glyphs {
				phase := 2 * math.Pi * (t - float64(i)*0.11)
				dy := 8.0 * math.Sin(phase)
				gx0 := int(math.Round(g.x0))
				gy0 := int(math.Round(g.y0 + dy))

				for y := range g.h {
					vRatio := clamp01(float64(y-24) / math.Max(1, float64(g.h-48)))
					for x := range g.w {
						idx := y*g.w + x
						a := g.alpha[idx]
						if a <= 0.005 {
							continue
						}
						nx, ny, nz := g.nx[idx], g.ny[idx], g.nz[idx]
						h := g.height[idx]

						// Diffuse + bevel shading
						ndotl := nx*lx + ny*ly + nz*lz
						ndoth := math.Max(0, nx*hx+ny*hy+nz*hz)
						spec := math.Pow(ndoth, 22.0)

						// Sweeping diagonal sheen across the wordmark
						worldX := float64(gx0 + x)
						worldY := float64(gy0 + y)
						diagPos := worldX + 0.45*(worldY-118.0)
						distSweep := (diagPos - sweepX) / 108.0
						sheen := math.Exp(-distSweep * distSweep)
						distWrap := (diagPos - (sweepX - float64(canvasW+360))) / 108.0
						sheen += math.Exp(-distWrap * distWrap)

						// Base vertical gradient
						baseR := brand.baseTop[0] - brand.baseDelta[0]*vRatio
						baseG := brand.baseTop[1] - brand.baseDelta[1]*vRatio
						baseB := brand.baseTop[2] - brand.baseDelta[2]*vRatio
						// Bevel shading: punchy highlights on lit bevel, deep warm umber on shadow bevel
						shade := 0.42 + 0.64*clamp01(ndotl)
						// Extra bevel contrast where surface tilts away from flat Z
						tilt := 1.0 - nz
						if ndotl < 0.25 {
							// Deepen shadow side of bevel for strong "embossy" relief
							shade *= 1.0 - 0.48*tilt*(0.25-ndotl)/0.75
						} else {
							// Brighten top-left bevel ridge
							shade += 0.34 * tilt * (ndotl - 0.25)
						}

						r := baseR * shade
						gr := baseG * shade
						b := baseB * shade

						// Specular + moving sheen (soft-knee preserves tone)
						glint := spec*(0.24+0.36*tilt) + sheen*(0.22+0.28*h)
						r = 1.0 - math.Exp(-(r+glint*brand.glintTint[0])*1.35)
						gr = 1.0 - math.Exp(-(gr+glint*brand.glintTint[1])*1.35)
						b = 1.0 - math.Exp(-(b+glint*brand.glintTint[2])*1.35)

						// Subtle letter-crest glow when raised in wave
						liftGlow := 0.045 * math.Max(0, math.Sin(phase))
						r += liftGlow * brand.liftTint[0]
						gr += liftGlow * brand.liftTint[1]
						b += liftGlow * brand.liftTint[2]
						blendPixel(img, gx0+x, gy0+y, r, gr, b, a)
					}
				}
			}

			// Sweep an indeterminate gold pulse across the recessed track.
			barW := 420.0
			barX0 := (float64(canvasW) - barW) / 2.0
			barY0 := 228.0
			barH := 6.0
			for py := int(barY0) - 2; py <= int(barY0+barH)+2; py++ {
				for px := int(barX0) - 2; px <= int(barX0+barW)+2; px++ {
					dx := math.Max(0, math.Max(barX0-float64(px), float64(px)-(barX0+barW)))
					dy := math.Max(0, math.Max(barY0-float64(py), float64(py)-(barY0+barH)))
					dist := math.Sqrt(dx*dx + dy*dy)
					if dist > 1.5 {
						continue
					}
					cov := clamp01(1.5 - dist)
					u := clamp01((float64(px) - barX0) / barW)
					pulseCenter := math.Mod(t+0.15, 1.0)
					dp := math.Abs(u - pulseCenter)
					if dp > 0.5 {
						dp = 1.0 - dp
					}
					glow := math.Exp(-(dp * dp) / (2.0 * 0.095 * 0.095))
					// Subtle #504945 recessed groove -> brand accent pulse
					r := 0.31 + brand.barPulse[0]*glow
					g := 0.28 + brand.barPulse[1]*glow
					b := 0.27 + brand.barPulse[2]*glow
					blendPixel(img, px, py, r, g, b, cov*(0.55+0.45*glow))
				}
			}

			outPath := filepath.Join(outDir, fmt.Sprintf("throbber-%04d.png", frame+1))
			if err := writeFrame(outPath, img); err != nil {
				fail.Do(func() { firstErr = fmt.Errorf("write frame %d: %w", frame+1, err) })
			}
		}(frame)
	}
	wg.Wait()
	return firstErr
}

func writeFrame(path string, img image.Image) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	err = png.Encode(f, img)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}
