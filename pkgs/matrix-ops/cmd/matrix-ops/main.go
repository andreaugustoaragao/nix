// Command matrix-ops implements the faragao.net Matrix Ops webhook receiver,
// morning health briefing builder, Loki config-change watcher, and mobile ChatOps bot.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"faragao.net/matrix-ops/internal/changes"
	"faragao.net/matrix-ops/internal/chatops"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/config"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
	"faragao.net/matrix-ops/internal/upgrade"
	"faragao.net/matrix-ops/internal/webhooks"
)

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "-h", "--help", "help":
			fmt.Fprintln(os.Stderr, "Usage: matrix-ops [serve] or matrix-ops preview ROOM --send")
			return
		case "preview":
			id, err := preview(os.Args[2:])
			if err != nil {
				log.Fatal(err)
			}
			fmt.Println(id)
			return
		case "upgrade-report":
			if len(os.Args) != 3 {
				log.Fatal("usage: matrix-ops upgrade-report HOST")
			}
			raw, err := io.ReadAll(io.LimitReader(os.Stdin, 32768))
			if err != nil {
				log.Fatal(err)
			}
			if err := json.NewEncoder(os.Stdout).Encode(upgrade.Render(os.Args[2], string(raw))); err != nil {
				log.Fatal(err)
			}
			return
		case "serve":
		default:
			log.Fatalf("unknown subcommand %q (want serve)", os.Args[1])
		}
	}

	if err := runServe(); err != nil {
		log.Fatalf("matrix-ops failed: %v", err)
	}
}

func runServe() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	st, err := state.Load(cfg.StateFile)
	if err != nil {
		return err
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	mx := matrix.NewClient(cfg.HomeserverURL, cfg.BotToken)
	botMXID, err := mx.WhoAmI(ctx)
	if err != nil {
		log.Printf("warn initial matrix whoami failed (will retry): %v", err)
	} else {
		log.Printf("matrix-ops identity=%s allowed_user=%s console=%s", botMXID, cfg.AllowedUser, cfg.ConsoleRoomID)
	}

	reg := metrics.New()
	be := clients.NewBackend(
		cfg.PrometheusURL,
		cfg.AlertmanagerURL,
		cfg.LokiURL,
		cfg.LokiQueryToken,
		cfg.NetwatchURL,
		cfg.NetwatchFleetToken,
	)

	wh := &webhooks.Server{
		Sender:          mx,
		Backend:         be,
		Store:           st,
		Metrics:         reg,
		BotMXID:         botMXID,
		AllowedUser:     cfg.AllowedUser,
		WebhookToken:    cfg.WebhookToken,
		AlertsRoomID:    cfg.AlertsRoomID,
		BriefingsRoomID: cfg.BriefingsRoomID,
		ConsoleRoomID:   cfg.ConsoleRoomID,
		ChangesRoomID:   cfg.ChangesRoomID,
		GrafanaBaseURL:  cfg.GrafanaBaseURL,
		Timezone:        cfg.Timezone,
	}

	bot := &chatops.Bot{
		Sender:         mx,
		Backend:        be,
		Metrics:        reg,
		BotMXID:        botMXID,
		AllowedUser:    cfg.AllowedUser,
		ConsoleRoomID:  cfg.ConsoleRoomID,
		ChangesRoomID:  cfg.ChangesRoomID,
		GrafanaBaseURL: cfg.GrafanaBaseURL,
		Timezone:       cfg.Timezone,
		WoLTargets:     cfg.WoLTargets,
	}

	watcher := &changes.Watcher{
		Backend:       be,
		Sender:        mx,
		Store:         st,
		Metrics:       reg,
		ChangesRoomID: cfg.ChangesRoomID,
		Interval:      cfg.ChangePollInterval,
		Timezone:      cfg.Timezone,
	}

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           wh.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("matrix-ops listening on %s (state=%s)", cfg.ListenAddr, cfg.StateFile)
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	go watcher.Run(ctx)
	rooms := []string{cfg.ConsoleRoomID}
	if os.Getenv("MATRIX_OPS_ASK") == "1" {
		for _, id := range []string{cfg.AlertsRoomID, cfg.BriefingsRoomID, cfg.ChangesRoomID} {
			if !slices.Contains(rooms, id) {
				rooms = append(rooms, id)
			}
		}
		bot.Ask = chatops.NewAssistant(ctx, rooms)
		go bot.Ask.RunTyping(mx, botMXID)
		go bot.Ask.Serve(bot, mx)
	}
	go runSyncLoop(ctx, mx, bot, wh, st, reg, rooms)

	select {
	case <-ctx.Done():
		shCtx, shCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer shCancel()
		return srv.Shutdown(shCtx)
	case err := <-errCh:
		return err
	}
}

func runSyncLoop(ctx context.Context, mx *matrix.Client, bot *chatops.Bot, wh *webhooks.Server, st *state.Store, reg *metrics.Registry, rooms []string) {
	backoff := 2 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		if bot.BotMXID == "" {
			if id, err := mx.WhoAmI(ctx); err == nil && id != "" {
				bot.BotMXID = id
				wh.BotMXID = id
				log.Printf("resolved matrix bot identity=%s", id)
			}
		}

		since := st.NextBatch()
		coldBoot := since == ""
		timeoutMS := 30000
		if coldBoot {
			timeoutMS = 0
		}

		nextBatch, events, err := mx.SyncOnce(ctx, since, rooms, timeoutMS)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			reg.SetSyncStatus(false, 0)
			log.Printf("warn matrix sync error (retry in %s): %v", backoff, err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff < 30*time.Second {
				backoff *= 2
				if backoff > 30*time.Second {
					backoff = 30 * time.Second
				}
			}
			continue
		}

		backoff = 2 * time.Second
		reg.SetSyncStatus(true, time.Now().UTC().Unix())
		if nextBatch != "" {
			if err := st.SetNextBatch(nextBatch); err != nil {
				log.Printf("warn persist next_batch: %v", err)
			}
		}

		// Never replay historical backlog commands when initializing an empty state file.
		if coldBoot {
			continue
		}

		now := time.Now().UTC()
		for _, ev := range events {
			cmdCtx, cmdCancel := context.WithTimeout(ctx, 25*time.Second)
			bot.HandleEvent(cmdCtx, ev, now)
			cmdCancel()
		}
	}
}
