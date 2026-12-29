#define _GNU_SOURCE

#include <cairo.h>
#include <epoxy/gl.h>
#include <errno.h>
#include <fcntl.h>
#include <gdk/gdkwayland.h>
#include <glib-unix.h>
#include <gtk-layer-shell.h>
#include <gtk/gtk.h>
#include <json-glib/json-glib.h>
#include <math.h>
#include <pango/pangocairo.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define MAX_FRAMES 600
#define FADE_IN_SEC 0.40
#define DEFAULT_WEATHER_MAX_AGE_SEC 21600
#define WEATHER_POLL_INTERVAL_US (30 * G_USEC_PER_SEC)

#define MAX_STREAM_SOCKETS 8
#define MAX_STREAM_CLIENTS 32
#define STREAM_MAX_DIM 4096
#define STREAM_MAX_PIXELS (4096ULL * 1024ULL)

#define PS_MSG_HELLO 1U
#define PS_MSG_REQUEST 2U
#define PS_MSG_BUFFER 1U
#define PS_MSG_FRAME 2U
#define PS_PROTO_VERSION 1U
#define PS_MAX_MESSAGES_PER_DISPATCH 16

typedef struct {
    char *path;
    int width;
    int height;
} StreamSocketSpec;

typedef struct {
    double r, g, b;
} Color;

typedef enum {
    WEATHER_ICON_CLEAR_DAY = 0,
    WEATHER_ICON_CLEAR_NIGHT,
    WEATHER_ICON_PARTLY_DAY,
    WEATHER_ICON_PARTLY_NIGHT,
    WEATHER_ICON_CLOUDY,
    WEATHER_ICON_FOG,
    WEATHER_ICON_RAIN,
    WEATHER_ICON_SNOW,
    WEATHER_ICON_STORM,
} WeatherIcon;

typedef enum {
    WEATHER_UNIT_METRIC = 0,
    WEATHER_UNIT_IMPERIAL,
    WEATHER_UNIT_BOTH,
} WeatherUnit;

typedef struct {
    bool valid;
    int64_t fetched_at;
    double temp_c;
    bool has_apparent;
    double apparent_c;
    int weather_code;
    bool is_day;
    bool has_daily;
    double high_c;
    double low_c;
    char location[128];
} WeatherData;

typedef struct {
    const char *frames_dir;
    Color bg;
    const char *font_family;
    bool show_clock;
    bool clock_24h;
    const char *weather_file;
    WeatherUnit weather_unit;
    const char *location_override;
    int weather_max_age_sec;
    int fps;
    int grace_ms;
    bool self_test;
    bool stop_running;
    const char *render_preview;
    int preview_w;
    int preview_h;
    StreamSocketSpec stream_sockets[MAX_STREAM_SOCKETS];
    size_t stream_socket_count;
} Config;

typedef struct {
    GdkMonitor *monitor;
    GtkWidget *window;
    GtkWidget *canvas;
    GtkWidget *gl_area;
    bool use_gl;
    bool gl_ready;
    guint tick_id;
    guint fallback_idle_id;
    gint64 frame_time_us;
    GLuint prog_bg;
    GLuint prog_quad;
    GLuint vao;
    GLuint tex_a;
    GLuint tex_b;
    GLuint tex_tele;
    int uploaded_a;
    int uploaded_b;
    int tele_w;
    int tele_h;
    int tele_scale;
    int tele_year;
    int tele_yday;
    int tele_hour;
    int tele_min;
    uint64_t tele_weather_gen;
    double phase;
    bool has_pointer_start;
    double start_x;
    double start_y;
    cairo_surface_t *bg_cache;
    int bg_cache_w;
    int bg_cache_h;
} MonitorOverlay;

typedef struct {
    Config cfg;
    cairo_surface_t **frames;
    size_t frame_count;
    int frame_w;
    int frame_h;
    gint64 start_us;
    guint timer_id;
    int lock_fd;
    GPtrArray *overlays;
    bool quitting;
    WeatherData weather;
    bool has_weather_stat;
    time_t weather_mtime_sec;
    long weather_mtime_nsec;
    off_t weather_size;
    gint64 next_weather_poll_us;
    uint64_t weather_gen;
} AppState;

static void print_usage(const char *prog) {
    fprintf(stderr,
        "Usage: %s --frames-dir DIR [options]\n"
        "\n"
        "Options:\n"
        "  --frames-dir DIR          Directory containing throbber-0001.png .. throbber-NNNN.png\n"
        "  --bg #RRGGBB              Background color (default: #282828)\n"
        "  --font FAMILY             Font family for ambient clock and weather (default: Inter)\n"
        "  --clock                   Show ambient local clock and date (default)\n"
        "  --no-clock                Hide ambient clock and date\n"
        "  --clock-format FMT        12h or 24h (default: 12h)\n"
        "  --weather-file PATH       Path to Noctalia weather.json cache\n"
        "  --weather-unit UNIT       both, metric, or imperial (default: both)\n"
        "  --location LABEL          Override displayed weather location label\n"
        "  --weather-max-age-sec N   Staleness cutoff in seconds, 0 disables (default: %d)\n"
        "  --fps N                   Animation frame rate, 1..60 (default: 30)\n"
        "  --grace-ms N              Startup grace window ignoring input (default: 400)\n"
        "  --self-test               Validate frames, drift bounds, and optional weather, then exit 0\n"
        "  --stop                    Stop any running wayland-screensaver instance via PID lockfile\n"
        "  --render-preview PATH     Render a single headless preview PNG and exit 0\n"
        "  --preview-size WxH        Dimensions for --render-preview (default: 1920x1080)\n"
        "  --stream-socket PATH:WxH  Serve headless Noctalia ui.pixelStream frames (repeatable)\n"
        "  -h, --help                Show this help and exit\n",
        prog, DEFAULT_WEATHER_MAX_AGE_SEC);
}

static bool parse_hex_color(const char *str, Color *out) {
    if (!str || str[0] != '#' || strlen(str) != 7) {
        return false;
    }
    char *end = NULL;
    unsigned long val = strtoul(str + 1, &end, 16);
    if (!end || *end != '\0') {
        return false;
    }
    out->r = ((val >> 16) & 0xff) / 255.0;
    out->g = ((val >> 8) & 0xff) / 255.0;
    out->b = (val & 0xff) / 255.0;
    return true;
}

static bool parse_int_arg(const char *str, int min_v, int max_v, int *out) {
    if (!str || *str == '\0') {
        return false;
    }
    char *end = NULL;
    errno = 0;
    long val = strtol(str, &end, 10);
    if (errno != 0 || !end || *end != '\0' || val < min_v || val > max_v) {
        return false;
    }
    *out = (int)val;
    return true;
}

static bool parse_size_arg(const char *str, int *out_w, int *out_h) {
    if (!str) {
        return false;
    }
    const char *sep = strchr(str, 'x');
    if (!sep) {
        sep = strchr(str, 'X');
    }
    if (!sep || sep == str || sep[1] == '\0') {
        return false;
    }
    g_autofree char *ws = g_strndup(str, (gsize)(sep - str));
    int w = 0, h = 0;
    if (!parse_int_arg(ws, 320, 7680, &w) || !parse_int_arg(sep + 1, 240, 4320, &h)) {
        return false;
    }
    *out_w = w;
    *out_h = h;
    return true;
}

static void free_stream_specs(Config *cfg) {
    for (size_t i = 0; i < cfg->stream_socket_count; i++) {
        g_free(cfg->stream_sockets[i].path);
        cfg->stream_sockets[i].path = NULL;
    }
    cfg->stream_socket_count = 0;
}

static bool parse_stream_socket_arg(const char *str, StreamSocketSpec *out) {
    if (!str || str[0] == '\0') {
        return false;
    }
    const char *sep = strrchr(str, ':');
    if (!sep || sep == str || sep[1] == '\0') {
        return false;
    }
    size_t path_len = (size_t)(sep - str);
    struct sockaddr_un addr;
    if (str[0] != '/' || path_len >= sizeof(addr.sun_path)) {
        return false;
    }
    const char *dim_str = sep + 1;
    const char *x_pos = strchr(dim_str, 'x');
    if (!x_pos) {
        x_pos = strchr(dim_str, 'X');
    }
    if (!x_pos || x_pos == dim_str || x_pos[1] == '\0') {
        return false;
    }
    g_autofree char *ws = g_strndup(dim_str, (gsize)(x_pos - dim_str));
    int w = 0, h = 0;
    if (!parse_int_arg(ws, 320, STREAM_MAX_DIM, &w) || !parse_int_arg(x_pos + 1, 240, STREAM_MAX_DIM, &h)) {
        return false;
    }
    if ((uint64_t)w * (uint64_t)h > STREAM_MAX_PIXELS) {
        return false;
    }
    out->path = g_strndup(str, path_len);
    out->width = w;
    out->height = h;
    return true;
}

static bool parse_args(int argc, char **argv, Config *cfg, bool *showed_help) {
    *showed_help = false;
    cfg->frames_dir = NULL;
    cfg->bg = (Color){ 0x28 / 255.0, 0x28 / 255.0, 0x28 / 255.0 };
    cfg->font_family = "Inter";
    cfg->show_clock = true;
    cfg->clock_24h = false;
    cfg->weather_file = NULL;
    cfg->weather_unit = WEATHER_UNIT_BOTH;
    cfg->location_override = NULL;
    cfg->weather_max_age_sec = DEFAULT_WEATHER_MAX_AGE_SEC;
    cfg->fps = 30;
    cfg->grace_ms = 400;
    cfg->self_test = false;
    cfg->stop_running = false;
    cfg->render_preview = NULL;
    cfg->preview_w = 1920;
    cfg->preview_h = 1080;
    cfg->stream_socket_count = 0;

    for (int i = 1; i < argc; i++) {
        const char *arg = argv[i];
        if (strcmp(arg, "-h") == 0 || strcmp(arg, "--help") == 0) {
            print_usage(argv[0]);
            *showed_help = true;
            return true;
        } else if (strcmp(arg, "--frames-dir") == 0 && i + 1 < argc) {
            cfg->frames_dir = argv[++i];
        } else if (strcmp(arg, "--bg") == 0 && i + 1 < argc) {
            if (!parse_hex_color(argv[++i], &cfg->bg)) {
                fprintf(stderr, "wayland-screensaver: invalid --bg color (expected #RRGGBB)\n");
                return false;
            }
        } else if (strcmp(arg, "--font") == 0 && i + 1 < argc) {
            cfg->font_family = argv[++i];
        } else if (strcmp(arg, "--clock") == 0) {
            cfg->show_clock = true;
        } else if (strcmp(arg, "--no-clock") == 0) {
            cfg->show_clock = false;
        } else if (strcmp(arg, "--clock-format") == 0 && i + 1 < argc) {
            const char *fmt = argv[++i];
            if (strcmp(fmt, "12h") == 0) {
                cfg->clock_24h = false;
            } else if (strcmp(fmt, "24h") == 0) {
                cfg->clock_24h = true;
            } else {
                fprintf(stderr, "wayland-screensaver: invalid --clock-format (expected 12h|24h)\n");
                return false;
            }
        } else if (strcmp(arg, "--weather-file") == 0 && i + 1 < argc) {
            cfg->weather_file = argv[++i];
        } else if (strcmp(arg, "--weather-unit") == 0 && i + 1 < argc) {
            const char *unit = argv[++i];
            if (strcmp(unit, "metric") == 0) {
                cfg->weather_unit = WEATHER_UNIT_METRIC;
            } else if (strcmp(unit, "imperial") == 0) {
                cfg->weather_unit = WEATHER_UNIT_IMPERIAL;
            } else if (strcmp(unit, "both") == 0) {
                cfg->weather_unit = WEATHER_UNIT_BOTH;
            } else {
                fprintf(stderr, "wayland-screensaver: invalid --weather-unit (expected both|metric|imperial)\n");
                return false;
            }
        } else if (strcmp(arg, "--location") == 0 && i + 1 < argc) {
            cfg->location_override = argv[++i];
        } else if (strcmp(arg, "--weather-max-age-sec") == 0 && i + 1 < argc) {
            if (!parse_int_arg(argv[++i], 0, 604800, &cfg->weather_max_age_sec)) {
                fprintf(stderr, "wayland-screensaver: invalid --weather-max-age-sec (expected 0..604800)\n");
                return false;
            }
        } else if (strcmp(arg, "--fps") == 0 && i + 1 < argc) {
            if (!parse_int_arg(argv[++i], 1, 60, &cfg->fps)) {
                fprintf(stderr, "wayland-screensaver: invalid --fps (expected 1..60)\n");
                return false;
            }
        } else if (strcmp(arg, "--grace-ms") == 0 && i + 1 < argc) {
            if (!parse_int_arg(argv[++i], 0, 5000, &cfg->grace_ms)) {
                fprintf(stderr, "wayland-screensaver: invalid --grace-ms (expected 0..5000)\n");
                return false;
            }
        } else if (strcmp(arg, "--self-test") == 0) {
            cfg->self_test = true;
        } else if (strcmp(arg, "--stop") == 0) {
            cfg->stop_running = true;
        } else if (strcmp(arg, "--render-preview") == 0 && i + 1 < argc) {
            cfg->render_preview = argv[++i];
        } else if (strcmp(arg, "--preview-size") == 0 && i + 1 < argc) {
            if (!parse_size_arg(argv[++i], &cfg->preview_w, &cfg->preview_h)) {
                fprintf(stderr, "wayland-screensaver: invalid --preview-size (expected WxH)\n");
                return false;
            }
        } else if (strcmp(arg, "--stream-socket") == 0 && i + 1 < argc) {
            if (cfg->stream_socket_count >= MAX_STREAM_SOCKETS) {
                fprintf(stderr, "wayland-screensaver: too many --stream-socket entries (max %d)\n",
                    MAX_STREAM_SOCKETS);
                return false;
            }
            if (!parse_stream_socket_arg(argv[++i], &cfg->stream_sockets[cfg->stream_socket_count])) {
                fprintf(stderr, "wayland-screensaver: invalid --stream-socket (expected /abs/path:WxH, max %llu px)\n",
                    (unsigned long long)STREAM_MAX_PIXELS);
                return false;
            }
            cfg->stream_socket_count++;
        } else {
            fprintf(stderr, "wayland-screensaver: unknown or incomplete option: %s\n", arg);
            print_usage(argv[0]);
            return false;
        }
    }

    if (!cfg->stop_running && (!cfg->frames_dir || cfg->frames_dir[0] == '\0')) {
        fprintf(stderr, "wayland-screensaver: --frames-dir is required\n");
        print_usage(argv[0]);
        return false;
    }
    return true;
}

static bool json_read_double(JsonObject *obj, const char *key, double *out) {
    if (!obj || !json_object_has_member(obj, key)) {
        return false;
    }
    JsonNode *node = json_object_get_member(obj, key);
    if (!node || JSON_NODE_TYPE(node) != JSON_NODE_VALUE || json_node_is_null(node)) {
        return false;
    }
    GType t = json_node_get_value_type(node);
    double v = 0.0;
    if (t == G_TYPE_DOUBLE) {
        v = json_node_get_double(node);
    } else if (t == G_TYPE_INT64) {
        v = (double)json_node_get_int(node);
    } else {
        return false;
    }
    if (!isfinite(v)) {
        return false;
    }
    *out = v;
    return true;
}

static bool json_read_int64(JsonObject *obj, const char *key, int64_t *out) {
    if (!obj || !json_object_has_member(obj, key)) {
        return false;
    }
    JsonNode *node = json_object_get_member(obj, key);
    if (!node || JSON_NODE_TYPE(node) != JSON_NODE_VALUE || json_node_is_null(node)) {
        return false;
    }
    GType t = json_node_get_value_type(node);
    if (t == G_TYPE_INT64) {
        *out = (int64_t)json_node_get_int(node);
        return true;
    }
    if (t == G_TYPE_DOUBLE) {
        double v = json_node_get_double(node);
        if (!isfinite(v)) {
            return false;
        }
        *out = (int64_t)llround(v);
        return true;
    }
    return false;
}

static bool json_read_bool(JsonObject *obj, const char *key, bool *out) {
    if (!obj || !json_object_has_member(obj, key)) {
        return false;
    }
    JsonNode *node = json_object_get_member(obj, key);
    if (!node || JSON_NODE_TYPE(node) != JSON_NODE_VALUE || json_node_is_null(node)) {
        return false;
    }
    if (json_node_get_value_type(node) != G_TYPE_BOOLEAN) {
        return false;
    }
    *out = json_node_get_boolean(node) ? true : false;
    return true;
}

static const char *json_read_string(JsonObject *obj, const char *key) {
    if (!obj || !json_object_has_member(obj, key)) {
        return NULL;
    }
    JsonNode *node = json_object_get_member(obj, key);
    if (!node || JSON_NODE_TYPE(node) != JSON_NODE_VALUE || json_node_is_null(node)) {
        return NULL;
    }
    if (json_node_get_value_type(node) != G_TYPE_STRING) {
        return NULL;
    }
    return json_node_get_string(node);
}

static double to_display_temp(double temp_c, bool imperial) {
    return imperial ? (32.0 + temp_c * 1.8) : temp_c;
}

static long round_temp(double value) {
    long r = (long)llround(value);
    return (r == 0) ? 0 : r;
}

static const char *weather_condition_text(int code) {
    if (code == 0) {
        return "Clear";
    }
    if (code == 1) {
        return "Mainly clear";
    }
    if (code == 2) {
        return "Partly cloudy";
    }
    if (code == 3) {
        return "Overcast";
    }
    if (code == 45 || code == 48) {
        return "Fog";
    }
    if (code >= 51 && code <= 55) {
        return "Drizzle";
    }
    if (code == 56 || code == 57) {
        return "Freezing drizzle";
    }
    if (code >= 61 && code <= 65) {
        return "Rain";
    }
    if (code == 66 || code == 67) {
        return "Freezing rain";
    }
    if (code >= 71 && code <= 77) {
        return "Snow";
    }
    if (code >= 80 && code <= 82) {
        return "Showers";
    }
    if (code == 85 || code == 86) {
        return "Snow showers";
    }
    if (code >= 95 && code <= 99) {
        return "Thunderstorm";
    }
    return "Cloudy";
}

static WeatherIcon weather_icon_for_code(int code, bool is_day) {
    if (code == 0) {
        return is_day ? WEATHER_ICON_CLEAR_DAY : WEATHER_ICON_CLEAR_NIGHT;
    }
    if (code == 1 || code == 2) {
        return is_day ? WEATHER_ICON_PARTLY_DAY : WEATHER_ICON_PARTLY_NIGHT;
    }
    if (code == 3) {
        return WEATHER_ICON_CLOUDY;
    }
    if (code == 45 || code == 48) {
        return WEATHER_ICON_FOG;
    }
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
        return WEATHER_ICON_RAIN;
    }
    if ((code >= 71 && code <= 77) || (code >= 85 && code <= 86)) {
        return WEATHER_ICON_SNOW;
    }
    if (code >= 95 && code <= 99) {
        return WEATHER_ICON_STORM;
    }
    return WEATHER_ICON_CLOUDY;
}

static bool weather_is_fresh(const WeatherData *w, int max_age_sec, time_t now) {
    if (!w || !w->valid) {
        return false;
    }
    if (max_age_sec <= 0) {
        return true;
    }
    if (w->fetched_at <= 0) {
        return false;
    }
    int64_t age = (int64_t)now - w->fetched_at;
    return age <= (int64_t)max_age_sec;
}

static bool load_weather_file(const char *path, int max_age_sec, WeatherData *out) {
    memset(out, 0, sizeof(*out));
    if (!path || path[0] == '\0') {
        return false;
    }

    g_autoptr(JsonParser) parser = json_parser_new();
    g_autoptr(GError) err = NULL;
    if (!json_parser_load_from_file(parser, path, &err)) {
        return false;
    }

    JsonNode *root = json_parser_get_root(parser);
    if (!root || JSON_NODE_TYPE(root) != JSON_NODE_OBJECT) {
        return false;
    }
    JsonObject *root_obj = json_node_get_object(root);
    if (!json_object_has_member(root_obj, "snapshot")) {
        return false;
    }
    JsonNode *snap_node = json_object_get_member(root_obj, "snapshot");
    if (!snap_node || JSON_NODE_TYPE(snap_node) != JSON_NODE_OBJECT) {
        return false;
    }
    JsonObject *snap = json_node_get_object(snap_node);

    bool valid = false;
    if (!json_read_bool(snap, "valid", &valid) || !valid) {
        return false;
    }

    int64_t fetched_at = 0;
    (void)json_read_int64(snap, "fetched_at", &fetched_at);

    if (!json_object_has_member(snap, "current")) {
        return false;
    }
    JsonNode *cur_node = json_object_get_member(snap, "current");
    if (!cur_node || JSON_NODE_TYPE(cur_node) != JSON_NODE_OBJECT) {
        return false;
    }
    JsonObject *cur = json_node_get_object(cur_node);

    double temp_c = 0.0;
    if (!json_read_double(cur, "temperature_c", &temp_c)) {
        return false;
    }

    double apparent_c = 0.0;
    bool has_apparent = json_read_double(cur, "apparent_temperature_c", &apparent_c);

    int64_t code64 = 0;
    if (!json_read_int64(cur, "weather_code", &code64)) {
        return false;
    }

    bool is_day = true;
    (void)json_read_bool(cur, "is_day", &is_day);

    WeatherData parsed;
    memset(&parsed, 0, sizeof(parsed));
    parsed.valid = true;
    parsed.fetched_at = fetched_at;
    parsed.temp_c = temp_c;
    parsed.has_apparent = has_apparent;
    parsed.apparent_c = apparent_c;
    parsed.weather_code = (int)code64;
    parsed.is_day = is_day;

    const char *loc_name = json_read_string(snap, "location_name");
    if (loc_name && loc_name[0] != '\0' && g_ascii_strcasecmp(loc_name, "Manual") != 0) {
        bool has_comma = false;
        bool has_digit = false;
        bool coords_only = true;
        for (const char *p = loc_name; *p != '\0'; p++) {
            unsigned char ch = (unsigned char)*p;
            if (ch == ',') {
                has_comma = true;
            } else if (g_ascii_isdigit(ch)) {
                has_digit = true;
            } else if (ch != ' ' && ch != '.' && ch != '-' && ch != '+' && ch != '\t') {
                coords_only = false;
                break;
            }
        }
        if (!(coords_only && has_comma && has_digit)) {
            g_strlcpy(parsed.location, loc_name, sizeof(parsed.location));
        }
    }

    if (json_object_has_member(snap, "forecast_days")) {
        JsonNode *days_node = json_object_get_member(snap, "forecast_days");
        if (days_node && JSON_NODE_TYPE(days_node) == JSON_NODE_ARRAY) {
            JsonArray *days = json_node_get_array(days_node);
            guint n = json_array_get_length(days);
            char today[16] = { 0 };
            time_t now = time(NULL);
            struct tm tm_now;
            if (localtime_r(&now, &tm_now)) {
                strftime(today, sizeof(today), "%Y-%m-%d", &tm_now);
            }

            JsonObject *chosen = NULL;
            JsonObject *fallback = NULL;
            for (guint i = 0; i < n; i++) {
                JsonNode *item_node = json_array_get_element(days, i);
                if (!item_node || JSON_NODE_TYPE(item_node) != JSON_NODE_OBJECT) {
                    continue;
                }
                JsonObject *item = json_node_get_object(item_node);
                if (!fallback) {
                    fallback = item;
                }
                const char *date_iso = json_read_string(item, "date_iso");
                if (today[0] != '\0' && date_iso && strcmp(date_iso, today) == 0) {
                    chosen = item;
                    break;
                }
            }
            if (!chosen) {
                chosen = fallback;
            }
            if (chosen) {
                double hi = 0.0, lo = 0.0;
                if (json_read_double(chosen, "temperature_max_c", &hi) &&
                    json_read_double(chosen, "temperature_min_c", &lo)) {
                    parsed.has_daily = true;
                    parsed.high_c = hi;
                    parsed.low_c = lo;
                }
            }
        }
    }

    if (!weather_is_fresh(&parsed, max_age_sec, time(NULL))) {
        return false;
    }

    *out = parsed;
    return true;
}

static void refresh_weather_if_needed(AppState *app, bool force) {
    if (!app->cfg.weather_file || app->cfg.weather_file[0] == '\0') {
        memset(&app->weather, 0, sizeof(app->weather));
        app->has_weather_stat = false;
        return;
    }

    gint64 now_us = g_get_monotonic_time();
    if (!force && now_us < app->next_weather_poll_us) {
        return;
    }
    app->next_weather_poll_us = now_us + WEATHER_POLL_INTERVAL_US;

    struct stat st;
    if (stat(app->cfg.weather_file, &st) != 0 || !S_ISREG(st.st_mode)) {
        if (app->weather.valid || app->has_weather_stat) {
            app->weather_gen++;
        }
        memset(&app->weather, 0, sizeof(app->weather));
        app->has_weather_stat = false;
        return;
    }

    if (!force && app->has_weather_stat &&
        st.st_mtim.tv_sec == app->weather_mtime_sec &&
        st.st_mtim.tv_nsec == app->weather_mtime_nsec &&
        st.st_size == app->weather_size) {
        if (!weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, time(NULL))) {
            if (app->weather.valid) {
                app->weather_gen++;
            }
            memset(&app->weather, 0, sizeof(app->weather));
        }
        return;
    }

    app->has_weather_stat = true;
    app->weather_mtime_sec = st.st_mtim.tv_sec;
    app->weather_mtime_nsec = st.st_mtim.tv_nsec;
    app->weather_size = st.st_size;

    WeatherData next;
    if (load_weather_file(app->cfg.weather_file, app->cfg.weather_max_age_sec, &next)) {
        app->weather = next;
    } else {
        memset(&app->weather, 0, sizeof(app->weather));
    }
    app->weather_gen++;
}

static bool load_frames(AppState *app) {
    app->frames = g_new0(cairo_surface_t *, MAX_FRAMES);
    app->frame_count = 0;
    app->frame_w = 0;
    app->frame_h = 0;

    for (int idx = 1; idx <= MAX_FRAMES; idx++) {
        g_autofree char *path = g_strdup_printf("%s/throbber-%04d.png", app->cfg.frames_dir, idx);
        if (!g_file_test(path, G_FILE_TEST_IS_REGULAR)) {
            break;
        }
        cairo_surface_t *surf = cairo_image_surface_create_from_png(path);
        if (cairo_surface_status(surf) != CAIRO_STATUS_SUCCESS) {
            fprintf(stderr, "wayland-screensaver: failed to load frame %s: %s\n",
                path, cairo_status_to_string(cairo_surface_status(surf)));
            cairo_surface_destroy(surf);
            return false;
        }
        int w = cairo_image_surface_get_width(surf);
        int h = cairo_image_surface_get_height(surf);
        if (w <= 0 || h <= 0) {
            fprintf(stderr, "wayland-screensaver: invalid frame dimensions in %s (%dx%d)\n", path, w, h);
            cairo_surface_destroy(surf);
            return false;
        }
        if (app->frame_count == 0) {
            app->frame_w = w;
            app->frame_h = h;
        } else if (w != app->frame_w || h != app->frame_h) {
            fprintf(stderr, "wayland-screensaver: frame dimension mismatch in %s (%dx%d != %dx%d)\n",
                path, w, h, app->frame_w, app->frame_h);
            cairo_surface_destroy(surf);
            return false;
        }
        app->frames[app->frame_count++] = surf;
    }

    if (app->frame_count == 0) {
        fprintf(stderr, "wayland-screensaver: no throbber-0001.png frames found in %s\n", app->cfg.frames_dir);
        return false;
    }
    return true;
}

static void free_bg_cache(cairo_surface_t **cache, int *cache_w, int *cache_h) {
    if (*cache) {
        cairo_surface_destroy(*cache);
        *cache = NULL;
    }
    *cache_w = 0;
    *cache_h = 0;
}

static uint32_t dither_hash(uint32_t x) {
    x ^= x >> 16;
    x *= 0x7feb352dU;
    x ^= x >> 15;
    x *= 0x846ca68bU;
    x ^= x >> 16;
    return x;
}

/* Pre-render a smooth radial vignette with triangular 1-LSB dither to eliminate 8-bit banding. */
static cairo_surface_t *ensure_bg_cache(Color bg, cairo_surface_t **cache, int *cache_w, int *cache_h,
    int width, int height) {
    if (*cache && *cache_w == width && *cache_h == height) {
        return *cache;
    }
    free_bg_cache(cache, cache_w, cache_h);

    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_RGB24, width, height);
    if (cairo_surface_status(surf) != CAIRO_STATUS_SUCCESS) {
        cairo_surface_destroy(surf);
        return NULL;
    }
    cairo_surface_flush(surf);

    unsigned char *data = cairo_image_surface_get_data(surf);
    int stride = cairo_image_surface_get_stride(surf);
    double inv_hw = 2.0 / fmax(1.0, (double)width);
    double inv_hh = 2.0 / fmax(1.0, (double)height);
    double base_r = bg.r * 255.0;
    double base_g = bg.g * 255.0;
    double base_b = bg.b * 255.0;

    for (int y = 0; y < height; y++) {
        uint32_t *row = (uint32_t *)(data + (size_t)y * (size_t)stride);
        double ny = ((double)y + 0.5) * inv_hh - 1.0;
        double ny2 = ny * ny;
        uint32_t row_seed = (uint32_t)y * 0x9e3779b1U;
        for (int x = 0; x < width; x++) {
            double nx = ((double)x + 0.5) * inv_hw - 1.0;
            double dist = sqrt(nx * nx + ny2);
            double t = (dist - 0.28) / 1.14;
            if (t < 0.0) {
                t = 0.0;
            } else if (t > 1.0) {
                t = 1.0;
            }
            double s = t * t * (3.0 - 2.0 * t);
            double gain = 1.0 - 0.24 * s;

            uint32_t h = dither_hash(row_seed ^ (uint32_t)x);
            double n1 = (double)(h & 0xffffU) / 65535.0;
            double n2 = (double)(h >> 16) / 65535.0;
            double dither = n1 - n2; /* triangular [-1, 1] LSB */

            int r = (int)lrint(base_r * gain + dither);
            int g = (int)lrint(base_g * gain + dither);
            int b = (int)lrint(base_b * gain + dither);
            if (r < 0) r = 0; else if (r > 255) r = 255;
            if (g < 0) g = 0; else if (g > 255) g = 255;
            if (b < 0) b = 0; else if (b > 255) b = 255;
            row[x] = ((uint32_t)r << 16) | ((uint32_t)g << 8) | (uint32_t)b;
        }
    }

    cairo_surface_mark_dirty(surf);
    *cache = surf;
    *cache_w = width;
    *cache_h = height;
    return surf;
}

static void free_frames(AppState *app) {
    if (!app->frames) {
        return;
    }
    for (size_t i = 0; i < app->frame_count; i++) {
        cairo_surface_destroy(app->frames[i]);
    }
    g_free(app->frames);
    app->frames = NULL;
    app->frame_count = 0;
}

static void compute_drift(double elapsed, double phase, int width, int height, double *dx, double *dy) {
    double max_dx = fmin(28.0, width * 0.020);
    double max_dy = fmin(18.0, height * 0.020);
    *dx = max_dx * sin(elapsed * 0.045 + phase);
    *dy = max_dy * sin(elapsed * 0.032 + phase * 1.3);
}

static PangoLayout *create_text_layout(cairo_t *cr, const char *family, double pt_size,
    PangoWeight weight, const char *text, bool tabular_nums, double letter_spacing_pt) {
    PangoLayout *layout = pango_cairo_create_layout(cr);
    g_autofree char *desc_str = g_strdup_printf("%s %.1f", family, pt_size);
    PangoFontDescription *desc = pango_font_description_from_string(desc_str);
    pango_font_description_set_weight(desc, weight);
    pango_layout_set_font_description(layout, desc);
    pango_font_description_free(desc);

    PangoAttrList *attrs = pango_attr_list_new();
    if (tabular_nums) {
        pango_attr_list_insert(attrs, pango_attr_font_features_new("tnum"));
    }
    if (letter_spacing_pt > 0.0) {
        pango_attr_list_insert(attrs, pango_attr_letter_spacing_new((int)llround(letter_spacing_pt * PANGO_SCALE)));
    }
    pango_layout_set_attributes(layout, attrs);
    pango_attr_list_unref(attrs);

    pango_layout_set_text(layout, text, -1);
    return layout;
}

static void layout_metrics(PangoLayout *layout, double *out_w, double *out_h, double *out_baseline) {
    int w = 0, h = 0;
    pango_layout_get_pixel_size(layout, &w, &h);
    *out_w = (double)w;
    *out_h = (double)h;
    *out_baseline = (double)pango_layout_get_baseline(layout) / (double)PANGO_SCALE;
}

/* Normalized 48x48 cloud silhouette with flat base and soft lobes. */
static void cloud_path(cairo_t *cr, double cx, double base_y, double scale) {
    cairo_save(cr);
    cairo_translate(cr, cx, base_y);
    cairo_scale(cr, scale, scale);
    cairo_new_path(cr);
    cairo_move_to(cr, -11.5, 0.0);
    cairo_line_to(cr, 11.5, 0.0);
    cairo_curve_to(cr, 16.5, 0.0, 17.5, -7.2, 12.2, -8.5);
    cairo_curve_to(cr, 11.5, -14.8, 3.2, -16.8, -0.8, -11.5);
    cairo_curve_to(cr, -5.2, -14.5, -11.0, -11.8, -11.2, -7.2);
    cairo_curve_to(cr, -16.2, -6.8, -16.4, 0.0, -11.5, 0.0);
    cairo_close_path(cr);
    cairo_restore(cr);
}

static void draw_sun_glyph(cairo_t *cr, double cx, double cy, double r, bool with_rays, double fade) {
    cairo_pattern_t *glow = cairo_pattern_create_radial(cx, cy, r * 0.4, cx, cy, r * 2.5);
    cairo_pattern_add_color_stop_rgba(glow, 0.0, 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0, 0.30 * fade);
    cairo_pattern_add_color_stop_rgba(glow, 1.0, 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0, 0.0);
    cairo_set_source(cr, glow);
    cairo_arc(cr, cx, cy, r * 2.5, 0.0, 2.0 * M_PI);
    cairo_fill(cr);
    cairo_pattern_destroy(glow);

    cairo_pattern_t *disk = cairo_pattern_create_radial(cx - r * 0.25, cy - r * 0.25, r * 0.1, cx, cy, r);
    cairo_pattern_add_color_stop_rgba(disk, 0.0, 0xfb / 255.0, 0xd8 / 255.0, 0x72 / 255.0, 0.96 * fade);
    cairo_pattern_add_color_stop_rgba(disk, 1.0, 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0, 0.92 * fade);
    cairo_set_source(cr, disk);
    cairo_arc(cr, cx, cy, r, 0.0, 2.0 * M_PI);
    cairo_fill(cr);
    cairo_pattern_destroy(disk);

    if (with_rays) {
        cairo_set_source_rgba(cr, 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0, 0.85 * fade);
        cairo_set_line_width(cr, 2.2);
        cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
        double r0 = r + 3.8;
        double r1 = r + 7.6;
        for (int i = 0; i < 8; i++) {
            double ang = i * (M_PI / 4.0);
            cairo_move_to(cr, cx + cos(ang) * r0, cy + sin(ang) * r0);
            cairo_line_to(cr, cx + cos(ang) * r1, cy + sin(ang) * r1);
            cairo_stroke(cr);
        }
    }
}

static void draw_moon_glyph(cairo_t *cr, double cx, double cy, double r, double fade) {
    cairo_push_group(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
    cairo_set_source_rgba(cr, 0xeb / 255.0, 0xdb / 255.0, 0xb2 / 255.0, 0.92 * fade);
    cairo_arc(cr, cx, cy, r, 0.0, 2.0 * M_PI);
    cairo_fill(cr);

    cairo_set_operator(cr, CAIRO_OPERATOR_DEST_OUT);
    cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 1.0);
    cairo_arc(cr, cx + r * 0.42, cy - r * 0.28, r * 0.86, 0.0, 2.0 * M_PI);
    cairo_fill(cr);
    cairo_pop_group_to_source(cr);
    cairo_paint(cr);
}

static void draw_star_sparkle(cairo_t *cr, double cx, double cy, double r, double alpha) {
    cairo_save(cr);
    cairo_translate(cr, cx, cy);
    cairo_new_path(cr);
    double c = r * (2.0 / 3.0);
    cairo_move_to(cr, 0.0, -r);
    cairo_curve_to(cr, 0.0, -c, c, 0.0, r, 0.0);
    cairo_curve_to(cr, c, 0.0, 0.0, c, 0.0, r);
    cairo_curve_to(cr, 0.0, c, -c, 0.0, -r, 0.0);
    cairo_curve_to(cr, -c, 0.0, 0.0, -c, 0.0, -r);
    cairo_close_path(cr);
    cairo_set_source_rgba(cr, 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0, alpha);
    cairo_fill(cr);
    cairo_restore(cr);
}

static void draw_cloud_layer(cairo_t *cr, double cx, double base_y, double scale,
    Color fill, double fill_alpha, Color stroke, double stroke_alpha, double line_w) {
    cloud_path(cr, cx, base_y, scale);
    cairo_set_source_rgba(cr, fill.r, fill.g, fill.b, fill_alpha);
    cairo_fill_preserve(cr);
    cairo_set_source_rgba(cr, stroke.r, stroke.g, stroke.b, stroke_alpha);
    cairo_set_line_width(cr, line_w);
    cairo_set_line_join(cr, CAIRO_LINE_JOIN_ROUND);
    cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
    cairo_stroke(cr);
}

static void draw_weather_icon(cairo_t *cr, WeatherIcon icon, double x, double y, double size, double fade) {
    const Color cream = { 0xeb / 255.0, 0xdb / 255.0, 0xb2 / 255.0 };
    const Color stone = { 0xd5 / 255.0, 0xc4 / 255.0, 0xa1 / 255.0 };
    const Color muted = { 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0 };
    const Color aqua = { 0x83 / 255.0, 0xa5 / 255.0, 0x98 / 255.0 };
    const Color gold = { 0xfa / 255.0, 0xbd / 255.0, 0x2f / 255.0 };

    cairo_save(cr);
    cairo_translate(cr, x, y);
    cairo_scale(cr, size / 48.0, size / 48.0);
    cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
    cairo_set_line_join(cr, CAIRO_LINE_JOIN_ROUND);

    switch (icon) {
    case WEATHER_ICON_CLEAR_DAY:
        draw_sun_glyph(cr, 24.0, 24.0, 9.2, true, fade);
        break;

    case WEATHER_ICON_CLEAR_NIGHT:
        draw_moon_glyph(cr, 23.0, 24.5, 11.8, fade);
        draw_star_sparkle(cr, 35.5, 14.0, 3.0, 0.78 * fade);
        draw_star_sparkle(cr, 38.5, 22.0, 1.8, 0.55 * fade);
        break;

    case WEATHER_ICON_PARTLY_DAY:
        cairo_push_group(cr);
        draw_sun_glyph(cr, 30.0, 17.5, 7.6, true, fade);
        cairo_set_operator(cr, CAIRO_OPERATOR_DEST_OUT);
        cloud_path(cr, 21.0, 35.0, 0.98);
        cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 1.0);
        cairo_fill(cr);
        cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
        draw_cloud_layer(cr, 21.0, 35.0, 0.98, cream, 0.16 * fade, stone, 0.90 * fade, 2.1);
        cairo_pop_group_to_source(cr);
        cairo_paint(cr);
        break;

    case WEATHER_ICON_PARTLY_NIGHT:
        cairo_push_group(cr);
        draw_moon_glyph(cr, 30.5, 17.0, 8.2, fade);
        draw_star_sparkle(cr, 14.0, 12.5, 2.0, 0.60 * fade);
        cairo_set_operator(cr, CAIRO_OPERATOR_DEST_OUT);
        cloud_path(cr, 21.0, 35.5, 0.98);
        cairo_set_source_rgba(cr, 0.0, 0.0, 0.0, 1.0);
        cairo_fill(cr);
        cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
        draw_cloud_layer(cr, 21.0, 35.5, 0.98, cream, 0.15 * fade, stone, 0.88 * fade, 2.1);
        cairo_pop_group_to_source(cr);
        cairo_paint(cr);
        break;

    case WEATHER_ICON_CLOUDY:
        draw_cloud_layer(cr, 29.0, 26.5, 0.72, muted, 0.16 * fade, muted, 0.68 * fade, 1.9);
        cairo_push_group(cr);
        draw_cloud_layer(cr, 21.5, 34.5, 1.02, cream, 0.14 * fade, stone, 0.90 * fade, 2.1);
        cairo_pop_group_to_source(cr);
        cairo_paint(cr);
        break;

    case WEATHER_ICON_FOG:
        draw_cloud_layer(cr, 24.0, 26.5, 0.94, cream, 0.12 * fade, stone, 0.82 * fade, 2.0);
        cairo_set_line_width(cr, 2.2);
        cairo_set_source_rgba(cr, muted.r, muted.g, muted.b, 0.78 * fade);
        cairo_move_to(cr, 11.5, 32.0);
        cairo_line_to(cr, 35.5, 32.0);
        cairo_stroke(cr);
        cairo_set_source_rgba(cr, muted.r, muted.g, muted.b, 0.58 * fade);
        cairo_move_to(cr, 15.0, 36.8);
        cairo_line_to(cr, 37.5, 36.8);
        cairo_stroke(cr);
        cairo_set_source_rgba(cr, muted.r, muted.g, muted.b, 0.40 * fade);
        cairo_move_to(cr, 12.5, 41.2);
        cairo_line_to(cr, 30.0, 41.2);
        cairo_stroke(cr);
        break;

    case WEATHER_ICON_RAIN:
        draw_cloud_layer(cr, 24.0, 27.5, 1.00, cream, 0.13 * fade, stone, 0.88 * fade, 2.1);
        cairo_set_source_rgba(cr, aqua.r, aqua.g, aqua.b, 0.92 * fade);
        cairo_set_line_width(cr, 2.2);
        cairo_move_to(cr, 17.5, 32.5);
        cairo_line_to(cr, 14.5, 39.5);
        cairo_stroke(cr);
        cairo_move_to(cr, 24.5, 32.5);
        cairo_line_to(cr, 21.0, 41.0);
        cairo_stroke(cr);
        cairo_move_to(cr, 31.5, 32.5);
        cairo_line_to(cr, 28.5, 39.5);
        cairo_stroke(cr);
        break;

    case WEATHER_ICON_SNOW:
        draw_cloud_layer(cr, 24.0, 27.5, 1.00, cream, 0.14 * fade, stone, 0.88 * fade, 2.1);
        cairo_set_source_rgba(cr, aqua.r, aqua.g, aqua.b, 0.90 * fade);
        for (int i = 0; i < 3; i++) {
            double sx = 16.5 + i * 7.5;
            double sy = (i == 1) ? 39.2 : 34.8;
            cairo_arc(cr, sx, sy, 2.0, 0.0, 2.0 * M_PI);
            cairo_fill(cr);
        }
        cairo_set_source_rgba(cr, cream.r, cream.g, cream.b, 0.72 * fade);
        cairo_arc(cr, 20.2, 41.2, 1.4, 0.0, 2.0 * M_PI);
        cairo_fill(cr);
        cairo_arc(cr, 27.8, 41.2, 1.4, 0.0, 2.0 * M_PI);
        cairo_fill(cr);
        break;

    case WEATHER_ICON_STORM:
        draw_cloud_layer(cr, 24.0, 26.5, 1.00, muted, 0.22 * fade, stone, 0.90 * fade, 2.1);
        cairo_set_source_rgba(cr, aqua.r, aqua.g, aqua.b, 0.76 * fade);
        cairo_set_line_width(cr, 2.0);
        cairo_move_to(cr, 15.5, 32.0);
        cairo_line_to(cr, 13.0, 38.5);
        cairo_stroke(cr);
        cairo_move_to(cr, 32.5, 32.0);
        cairo_line_to(cr, 30.0, 38.5);
        cairo_stroke(cr);
        /* Crisp lightning bolt */
        cairo_new_path(cr);
        cairo_move_to(cr, 25.5, 28.5);
        cairo_line_to(cr, 20.2, 36.2);
        cairo_line_to(cr, 24.3, 36.2);
        cairo_line_to(cr, 22.4, 43.2);
        cairo_line_to(cr, 28.8, 34.2);
        cairo_line_to(cr, 24.7, 34.2);
        cairo_close_path(cr);
        cairo_set_source_rgba(cr, gold.r, gold.g, gold.b, 0.96 * fade);
        cairo_fill(cr);
        break;
    }

    cairo_restore(cr);
}

static const char *effective_location_label(const AppState *app) {
    if (app->cfg.location_override && app->cfg.location_override[0] != '\0') {
        return app->cfg.location_override;
    }
    if (app->weather.location[0] != '\0') {
        return app->weather.location;
    }
    return NULL;
}

static void draw_ambient_telemetry(cairo_t *cr, const AppState *app, double cx, double top_y,
    int viewport_w, int viewport_h, double fade) {
    bool show_clock = app->cfg.show_clock;
    bool show_weather = weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, time(NULL));
    if (!show_clock && !show_weather) {
        return;
    }

    double ui_scale = fmin(viewport_w / 1550.0, viewport_h / 920.0);
    ui_scale = fmax(0.78, fmin(1.30, ui_scale));

    double primary_pt = 46.0 * ui_scale;
    double unit_pt = 21.0 * ui_scale;
    double slash_pt = 22.0 * ui_scale;
    double alt_temp_pt = 32.0 * ui_scale;
    double alt_unit_pt = 16.0 * ui_scale;
    double secondary_pt = 13.8 * ui_scale;
    double micro_pt = 12.0 * ui_scale;
    double row_gap = 6.0 * ui_scale;
    double micro_gap = 5.0 * ui_scale;
    double divider_gap = 32.0 * ui_scale;
    double icon_size = 66.0 * ui_scale;
    double icon_gap = 15.0 * ui_scale;

    bool dual_units = (app->cfg.weather_unit == WEATHER_UNIT_BOTH);
    bool imperial_only = (app->cfg.weather_unit == WEATHER_UNIT_IMPERIAL);

    char time_buf[32] = { 0 };
    char date_buf[64] = { 0 };
    const char *ampm_str = NULL;
    if (show_clock) {
        time_t now = time(NULL);
        struct tm tm_now;
        if (!localtime_r(&now, &tm_now)) {
            show_clock = false;
        } else {
            const char *fmt = app->cfg.clock_24h ? "%H:%M" : "%-I:%M";
            if (strftime(time_buf, sizeof(time_buf), fmt, &tm_now) == 0) {
                show_clock = false;
            } else {
                if (!app->cfg.clock_24h) {
                    ampm_str = (tm_now.tm_hour >= 12) ? "PM" : "AM";
                }
                if (strftime(date_buf, sizeof(date_buf), "%a, %b %-d", &tm_now) == 0) {
                    date_buf[0] = '\0';
                }
            }
        }
    }

    g_autoptr(PangoLayout) time_l = NULL;
    g_autoptr(PangoLayout) ampm_l = NULL;
    g_autoptr(PangoLayout) date_l = NULL;
    double time_w = 0, time_h = 0, time_base = 0;
    double ampm_w = 0, ampm_h = 0, ampm_base = 0;
    double date_w = 0, date_h = 0, date_base = 0;
    double clock_top_w = 0, clock_cluster_w = 0;
    double ampm_gap = 6.0 * ui_scale;

    if (show_clock) {
        time_l = create_text_layout(cr, app->cfg.font_family, primary_pt, PANGO_WEIGHT_LIGHT,
            time_buf, true, 0.8);
        layout_metrics(time_l, &time_w, &time_h, &time_base);
        clock_top_w = time_w;
        if (ampm_str) {
            ampm_l = create_text_layout(cr, app->cfg.font_family, 17.0 * ui_scale, PANGO_WEIGHT_NORMAL,
                ampm_str, false, 0.7);
            layout_metrics(ampm_l, &ampm_w, &ampm_h, &ampm_base);
            clock_top_w += ampm_gap + ampm_w;
        }
        if (date_buf[0] != '\0') {
            date_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
                date_buf, false, 0.45);
            layout_metrics(date_l, &date_w, &date_h, &date_base);
        }
        clock_cluster_w = fmax(clock_top_w, date_w);
    }

    g_autoptr(PangoLayout) temp_l = NULL;
    g_autoptr(PangoLayout) unit_l = NULL;
    g_autoptr(PangoLayout) slash_l = NULL;
    g_autoptr(PangoLayout) alt_temp_l = NULL;
    g_autoptr(PangoLayout) alt_unit_l = NULL;
    g_autoptr(PangoLayout) cond_l = NULL;
    g_autoptr(PangoLayout) hl_sep1_l = NULL;
    g_autoptr(PangoLayout) hl_c_l = NULL;
    g_autoptr(PangoLayout) hl_sep2_l = NULL;
    g_autoptr(PangoLayout) hl_f_l = NULL;
    g_autoptr(PangoLayout) micro_feels_l = NULL;
    g_autoptr(PangoLayout) micro_sep_l = NULL;
    g_autoptr(PangoLayout) micro_loc_l = NULL;

    double temp_w = 0, temp_h = 0, temp_base = 0;
    double unit_w = 0, unit_h = 0, unit_base = 0;
    double slash_w = 0, slash_h = 0, slash_base = 0;
    double alt_temp_w = 0, alt_temp_h = 0, alt_temp_base = 0;
    double alt_unit_w = 0, alt_unit_h = 0, alt_unit_base = 0;
    double cond_w = 0, cond_h = 0, cond_base = 0;
    double hl_sep1_w = 0, hl_sep1_h = 0, hl_sep1_base = 0;
    double hl_c_w = 0, hl_c_h = 0, hl_c_base = 0;
    double hl_sep2_w = 0, hl_sep2_h = 0, hl_sep2_base = 0;
    double hl_f_w = 0, hl_f_h = 0, hl_f_base = 0;
    double micro_feels_w = 0, micro_feels_h = 0, micro_feels_base = 0;
    double micro_sep_w = 0, micro_sep_h = 0, micro_sep_base = 0;
    double micro_loc_w = 0, micro_loc_h = 0, micro_loc_base = 0;
    double w_top_w = 0, w_bot_w = 0, w_micro_w = 0, w_text_w = 0, weather_cluster_w = 0;

    if (show_weather) {
        long temp_c_r = round_temp(app->weather.temp_c);
        long temp_f_r = round_temp(to_display_temp(app->weather.temp_c, true));
        long primary_r = imperial_only ? temp_f_r : temp_c_r;
        const char *primary_unit = imperial_only ? "\u00b0F" : "\u00b0C";

        char temp_buf[24];
        snprintf(temp_buf, sizeof(temp_buf), "%ld", primary_r);
        /* Proportional numerals so negative signs kern naturally (no wide "- 2" gap). */
        temp_l = create_text_layout(cr, app->cfg.font_family, primary_pt, PANGO_WEIGHT_LIGHT,
            temp_buf, false, 0.0);
        layout_metrics(temp_l, &temp_w, &temp_h, &temp_base);

        unit_l = create_text_layout(cr, app->cfg.font_family, unit_pt, PANGO_WEIGHT_LIGHT,
            primary_unit, false, 0.0);
        layout_metrics(unit_l, &unit_w, &unit_h, &unit_base);
        w_top_w = temp_w + 1.5 * ui_scale + unit_w;

        if (dual_units) {
            char alt_buf[24];
            snprintf(alt_buf, sizeof(alt_buf), "%ld", temp_f_r);
            slash_l = create_text_layout(cr, app->cfg.font_family, slash_pt, PANGO_WEIGHT_LIGHT,
                "/", false, 0.0);
            alt_temp_l = create_text_layout(cr, app->cfg.font_family, alt_temp_pt, PANGO_WEIGHT_LIGHT,
                alt_buf, false, 0.0);
            alt_unit_l = create_text_layout(cr, app->cfg.font_family, alt_unit_pt, PANGO_WEIGHT_LIGHT,
                "\u00b0F", false, 0.0);
            layout_metrics(slash_l, &slash_w, &slash_h, &slash_base);
            layout_metrics(alt_temp_l, &alt_temp_w, &alt_temp_h, &alt_temp_base);
            layout_metrics(alt_unit_l, &alt_unit_w, &alt_unit_h, &alt_unit_base);
            w_top_w += 10.0 * ui_scale + slash_w + 10.0 * ui_scale + alt_temp_w + 1.0 * ui_scale + alt_unit_w;
        }

        const char *cond = weather_condition_text(app->weather.weather_code);
        cond_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
            cond, false, 0.25);
        layout_metrics(cond_l, &cond_w, &cond_h, &cond_base);
        w_bot_w = cond_w;

        if (app->weather.has_daily) {
            long hi_c_r = round_temp(app->weather.high_c);
            long lo_c_r = round_temp(app->weather.low_c);
            long hi_f_r = round_temp(to_display_temp(app->weather.high_c, true));
            long lo_f_r = round_temp(to_display_temp(app->weather.low_c, true));

            hl_sep1_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
                "  \u00b7  ", false, 0.0);
            layout_metrics(hl_sep1_l, &hl_sep1_w, &hl_sep1_h, &hl_sep1_base);

            char hl_buf1[64];
            if (dual_units) {
                snprintf(hl_buf1, sizeof(hl_buf1), "%ld\u00b0 / %ld\u00b0C", hi_c_r, lo_c_r);
            } else if (imperial_only) {
                snprintf(hl_buf1, sizeof(hl_buf1), "H %ld\u00b0  L %ld\u00b0", hi_f_r, lo_f_r);
            } else {
                snprintf(hl_buf1, sizeof(hl_buf1), "H %ld\u00b0  L %ld\u00b0", hi_c_r, lo_c_r);
            }
            hl_c_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
                hl_buf1, false, 0.2);
            layout_metrics(hl_c_l, &hl_c_w, &hl_c_h, &hl_c_base);
            w_bot_w += hl_sep1_w + hl_c_w;

            if (dual_units) {
                char hl_buf2[64];
                snprintf(hl_buf2, sizeof(hl_buf2), "%ld\u00b0 / %ld\u00b0F", hi_f_r, lo_f_r);
                hl_sep2_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
                    "  \u00b7  ", false, 0.0);
                hl_f_l = create_text_layout(cr, app->cfg.font_family, secondary_pt, PANGO_WEIGHT_NORMAL,
                    hl_buf2, false, 0.2);
                layout_metrics(hl_sep2_l, &hl_sep2_w, &hl_sep2_h, &hl_sep2_base);
                layout_metrics(hl_f_l, &hl_f_w, &hl_f_h, &hl_f_base);
                w_bot_w += hl_sep2_w + hl_f_w;
            }
        }

        if (app->weather.has_apparent && fabs(app->weather.apparent_c - app->weather.temp_c) >= 1.5) {
            long app_c_r = round_temp(app->weather.apparent_c);
            long app_f_r = round_temp(to_display_temp(app->weather.apparent_c, true));
            char feels_buf[64];
            if (dual_units) {
                snprintf(feels_buf, sizeof(feels_buf), "Feels %ld\u00b0C / %ld\u00b0F", app_c_r, app_f_r);
            } else if (imperial_only) {
                snprintf(feels_buf, sizeof(feels_buf), "Feels %ld\u00b0", app_f_r);
            } else {
                snprintf(feels_buf, sizeof(feels_buf), "Feels %ld\u00b0", app_c_r);
            }
            micro_feels_l = create_text_layout(cr, app->cfg.font_family, micro_pt, PANGO_WEIGHT_NORMAL,
                feels_buf, false, 0.2);
            layout_metrics(micro_feels_l, &micro_feels_w, &micro_feels_h, &micro_feels_base);
            w_micro_w += micro_feels_w;
        }

        const char *loc_label = effective_location_label(app);
        if (loc_label) {
            if (micro_feels_l) {
                micro_sep_l = create_text_layout(cr, app->cfg.font_family, micro_pt, PANGO_WEIGHT_NORMAL,
                    "  \u00b7  ", false, 0.0);
                layout_metrics(micro_sep_l, &micro_sep_w, &micro_sep_h, &micro_sep_base);
                w_micro_w += micro_sep_w;
            }
            micro_loc_l = create_text_layout(cr, app->cfg.font_family, micro_pt, PANGO_WEIGHT_NORMAL,
                loc_label, false, 0.25);
            layout_metrics(micro_loc_l, &micro_loc_w, &micro_loc_h, &micro_loc_base);
            w_micro_w += micro_loc_w;
        }

        w_text_w = fmax(w_top_w, fmax(w_bot_w, w_micro_w));
        weather_cluster_w = icon_size + icon_gap + w_text_w;
    }

    if (!show_clock && !show_weather) {
        return;
    }

    double top_baseline_h = fmax(time_base, temp_base);
    double top_descent_h = fmax(show_clock ? (time_h - time_base) : 0.0,
                                show_weather ? (temp_h - temp_base) : 0.0);
    double top_line_y = top_y;
    double primary_baseline_y = top_line_y + top_baseline_h;
    double bot_line_y = primary_baseline_y + top_descent_h + row_gap;
    double bot_baseline_y = bot_line_y + fmax(date_base, cond_base);
    double bot_descent_h = fmax(date_l ? (date_h - date_base) : 0.0,
                                cond_l ? (cond_h - cond_base) : 0.0);
    double main_rows_h = (bot_baseline_y + bot_descent_h) - top_line_y;

    bool has_micro = (micro_feels_l != NULL || micro_loc_l != NULL);
    double micro_line_y = bot_baseline_y + bot_descent_h + micro_gap;
    double micro_base_h = fmax(micro_feels_base, micro_loc_base);
    double micro_h = fmax(micro_feels_h, micro_loc_h);
    double cluster_h = has_micro ? ((micro_line_y + micro_h) - top_line_y) : main_rows_h;

    bool dual_side_by_side = show_clock && show_weather &&
        (clock_cluster_w + divider_gap * 2.0 + weather_cluster_w) <= (viewport_w * 0.88);

    double clock_x_end = 0.0;
    double weather_x_start = 0.0;
    double weather_y_shift = 0.0;
    bool clock_align_center = false;

    if (dual_side_by_side) {
        /* Anchor the vertical hairline to the exact wordmark symmetry axis whenever both halves fit. */
        double divider_x = cx;
        if ((clock_cluster_w + divider_gap) > (viewport_w * 0.45) ||
            (weather_cluster_w + divider_gap) > (viewport_w * 0.45)) {
            double total_w = clock_cluster_w + divider_gap * 2.0 + weather_cluster_w;
            divider_x = cx - total_w / 2.0 + clock_cluster_w + divider_gap;
        }
        clock_x_end = divider_x - divider_gap;
        weather_x_start = divider_x + divider_gap;

        double div_pad = 2.0 * ui_scale;
        cairo_pattern_t *div_pat = cairo_pattern_create_linear(0.0, top_line_y + div_pad, 0.0, top_line_y + cluster_h - div_pad);
        cairo_pattern_add_color_stop_rgba(div_pat, 0.0, 0x7c / 255.0, 0x6f / 255.0, 0x64 / 255.0, 0.0);
        cairo_pattern_add_color_stop_rgba(div_pat, 0.5, 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0, 0.60 * fade);
        cairo_pattern_add_color_stop_rgba(div_pat, 1.0, 0x7c / 255.0, 0x6f / 255.0, 0x64 / 255.0, 0.0);
        cairo_set_source(cr, div_pat);
        cairo_set_line_width(cr, fmax(1.0, 1.25 * ui_scale));
        cairo_move_to(cr, divider_x, top_line_y + div_pad);
        cairo_line_to(cr, divider_x, top_line_y + cluster_h - div_pad);
        cairo_stroke(cr);
        cairo_pattern_destroy(div_pat);
    } else if (show_clock && show_weather) {
        clock_align_center = true;
        weather_x_start = cx - weather_cluster_w / 2.0;
        weather_y_shift = main_rows_h + 26.0 * ui_scale;
    } else if (show_clock) {
        clock_align_center = true;
    } else {
        weather_x_start = cx - weather_cluster_w / 2.0;
    }

    if (show_clock && time_l) {
        double tx = clock_align_center ? (cx - clock_top_w / 2.0) : (clock_x_end - clock_top_w);
        /* Gruvbox #ebdbb2 */
        cairo_set_source_rgba(cr, 0xeb / 255.0, 0xdb / 255.0, 0xb2 / 255.0, 0.90 * fade);
        cairo_move_to(cr, tx, primary_baseline_y - time_base);
        pango_cairo_show_layout(cr, time_l);

        if (ampm_l) {
            /* Gruvbox #a89984 */
            cairo_set_source_rgba(cr, 0xa8 / 255.0, 0x99 / 255.0, 0x84 / 255.0, 0.76 * fade);
            cairo_move_to(cr, tx + time_w + ampm_gap, primary_baseline_y - ampm_base);
            pango_cairo_show_layout(cr, ampm_l);
        }

        if (date_l) {
            double dx_pos = clock_align_center ? (cx - date_w / 2.0) : (clock_x_end - date_w);
            /* Gruvbox #a89984 */
            cairo_set_source_rgba(cr, 0xa8 / 255.0, 0x99 / 255.0, 0x84 / 255.0, 0.72 * fade);
            cairo_move_to(cr, dx_pos, bot_baseline_y - date_base);
            pango_cairo_show_layout(cr, date_l);
        }
    }

    if (show_weather && temp_l) {
        double wy_top = top_line_y + weather_y_shift;
        double wy_primary_base = primary_baseline_y + weather_y_shift;
        double wy_bot_base = bot_baseline_y + weather_y_shift;
        double wy_micro_base = micro_line_y + micro_base_h + weather_y_shift;
        /* Center icon optically against primary + secondary rows so micro-line 3 does not drag it down. */
        double icon_y = wy_top + (main_rows_h - icon_size) / 2.0;

        WeatherIcon icon = weather_icon_for_code(app->weather.weather_code, app->weather.is_day);
        draw_weather_icon(cr, icon, weather_x_start, icon_y, icon_size, fade);

        double text_x = weather_x_start + icon_size + icon_gap;
        /* Primary temperature number (#ebdbb2) */
        cairo_set_source_rgba(cr, 0xeb / 255.0, 0xdb / 255.0, 0xb2 / 255.0, 0.90 * fade);
        cairo_move_to(cr, text_x, wy_primary_base - temp_base);
        pango_cairo_show_layout(cr, temp_l);

        /* Raised primary unit (#a89984) */
        double cur_x = text_x + temp_w + 1.5 * ui_scale;
        double unit_y = (wy_primary_base - temp_base) + 5.5 * ui_scale;
        cairo_set_source_rgba(cr, 0xa8 / 255.0, 0x99 / 255.0, 0x84 / 255.0, 0.76 * fade);
        cairo_move_to(cr, cur_x, unit_y);
        pango_cairo_show_layout(cr, unit_l);
        cur_x += unit_w;

        if (dual_units && slash_l && alt_temp_l && alt_unit_l) {
            cur_x += 10.0 * ui_scale;
            double slash_y = (wy_primary_base - temp_base) + (temp_h - slash_h) * 0.48;
            cairo_set_source_rgba(cr, 0x66 / 255.0, 0x5c / 255.0, 0x54 / 255.0, 0.72 * fade);
            cairo_move_to(cr, cur_x, slash_y);
            pango_cairo_show_layout(cr, slash_l);
            cur_x += slash_w + 10.0 * ui_scale;

            /* Paired °F temperature baseline-aligned with °C (#d5c4a1) */
            cairo_set_source_rgba(cr, 0xd5 / 255.0, 0xc4 / 255.0, 0xa1 / 255.0, 0.86 * fade);
            cairo_move_to(cr, cur_x, wy_primary_base - alt_temp_base);
            pango_cairo_show_layout(cr, alt_temp_l);
            cur_x += alt_temp_w + 1.0 * ui_scale;

            double alt_unit_y = (wy_primary_base - alt_temp_base) + 3.8 * ui_scale;
            cairo_set_source_rgba(cr, 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0, 0.76 * fade);
            cairo_move_to(cr, cur_x, alt_unit_y);
            pango_cairo_show_layout(cr, alt_unit_l);
        }

        /* Row 2: Condition · High/Low (°C · °F in dual mode) */
        if (cond_l) {
            double bx = text_x;
            cairo_set_source_rgba(cr, 0xd5 / 255.0, 0xc4 / 255.0, 0xa1 / 255.0, 0.80 * fade);
            cairo_move_to(cr, bx, wy_bot_base - cond_base);
            pango_cairo_show_layout(cr, cond_l);
            bx += cond_w;

            if (hl_sep1_l && hl_c_l) {
                cairo_set_source_rgba(cr, 0x66 / 255.0, 0x5c / 255.0, 0x54 / 255.0, 0.85 * fade);
                cairo_move_to(cr, bx, wy_bot_base - hl_sep1_base);
                pango_cairo_show_layout(cr, hl_sep1_l);
                bx += hl_sep1_w;

                cairo_set_source_rgba(cr, 0xa8 / 255.0, 0x99 / 255.0, 0x84 / 255.0, 0.72 * fade);
                cairo_move_to(cr, bx, wy_bot_base - hl_c_base);
                pango_cairo_show_layout(cr, hl_c_l);
                bx += hl_c_w;
            }

            if (hl_sep2_l && hl_f_l) {
                cairo_set_source_rgba(cr, 0x66 / 255.0, 0x5c / 255.0, 0x54 / 255.0, 0.85 * fade);
                cairo_move_to(cr, bx, wy_bot_base - hl_sep2_base);
                pango_cairo_show_layout(cr, hl_sep2_l);
                bx += hl_sep2_w;

                cairo_set_source_rgba(cr, 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0, 0.66 * fade);
                cairo_move_to(cr, bx, wy_bot_base - hl_f_base);
                pango_cairo_show_layout(cr, hl_f_l);
            }
        }

        /* Optional quiet micro-line 3: Feels-like and/or location label */
        if (has_micro) {
            double mx = text_x;
            if (micro_feels_l) {
                cairo_set_source_rgba(cr, 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0, 0.66 * fade);
                cairo_move_to(cr, mx, wy_micro_base - micro_feels_base);
                pango_cairo_show_layout(cr, micro_feels_l);
                mx += micro_feels_w;
            }
            if (micro_sep_l) {
                cairo_set_source_rgba(cr, 0x66 / 255.0, 0x5c / 255.0, 0x54 / 255.0, 0.78 * fade);
                cairo_move_to(cr, mx, wy_micro_base - micro_sep_base);
                pango_cairo_show_layout(cr, micro_sep_l);
                mx += micro_sep_w;
            }
            if (micro_loc_l) {
                cairo_set_source_rgba(cr, 0x92 / 255.0, 0x83 / 255.0, 0x74 / 255.0, 0.66 * fade);
                cairo_move_to(cr, mx, wy_micro_base - micro_loc_base);
                pango_cairo_show_layout(cr, micro_loc_l);
            }
        }
    }
}

static void render_scene(cairo_t *cr, const AppState *app, int width, int height,
    size_t frame_idx, double fade, double dx, double dy,
    cairo_surface_t **bg_cache, int *bg_cache_w, int *bg_cache_h) {
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_surface_t *bg = ensure_bg_cache(app->cfg.bg, bg_cache, bg_cache_w, bg_cache_h, width, height);
    if (bg) {
        cairo_set_source_surface(cr, bg, 0.0, 0.0);
        cairo_paint(cr);
    } else {
        cairo_set_source_rgb(cr, app->cfg.bg.r, app->cfg.bg.g, app->cfg.bg.b);
        cairo_paint(cr);
    }
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);

    bool has_telemetry = app->cfg.show_clock ||
        weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, time(NULL));

    double scale = fmin(1.0, (width * 0.78) / (double)app->frame_w);
    double max_h_scale = (height * (has_telemetry ? 0.50 : 0.72)) / (double)app->frame_h;
    scale = fmin(scale, max_h_scale);
    if (scale <= 0.05) {
        scale = 0.05;
    }

    double draw_w = app->frame_w * scale;
    double draw_h = app->frame_h * scale;
    double ui_scale = fmax(0.78, fmin(1.30, fmin(width / 1550.0, height / 920.0)));
    double shift_up = has_telemetry ? (58.0 * ui_scale) : 0.0;
    double cx = width / 2.0 + dx;
    double cy = height / 2.0 + dy - shift_up;
    double ox = cx - draw_w / 2.0;
    double oy = cy - draw_h / 2.0;

    cairo_surface_t *frame = app->frames[frame_idx % app->frame_count];
    cairo_save(cr);
    cairo_translate(cr, ox, oy);
    cairo_scale(cr, scale, scale);
    cairo_set_source_surface(cr, frame, 0.0, 0.0);
    cairo_pattern_set_filter(cairo_get_source(cr), CAIRO_FILTER_BILINEAR);
    cairo_paint_with_alpha(cr, fade);
    cairo_restore(cr);

    if (has_telemetry) {
        draw_ambient_telemetry(cr, app, cx, oy + draw_h + 18.0 * ui_scale, width, height, fade);
    }
}

static bool render_preview_png(AppState *app) {
    if (!load_frames(app)) {
        return false;
    }
    refresh_weather_if_needed(app, true);

    cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_ARGB32,
        app->cfg.preview_w, app->cfg.preview_h);
    if (cairo_surface_status(surface) != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "wayland-screensaver: failed to create preview surface\n");
        cairo_surface_destroy(surface);
        return false;
    }

    cairo_t *cr = cairo_create(surface);
    size_t mid_frame = app->frame_count / 2;
    cairo_surface_t *bg_cache = NULL;
    int bg_w = 0, bg_h = 0;
    render_scene(cr, app, app->cfg.preview_w, app->cfg.preview_h, mid_frame, 1.0, 0.0, 0.0,
        &bg_cache, &bg_w, &bg_h);
    free_bg_cache(&bg_cache, &bg_w, &bg_h);
    cairo_destroy(cr);

    cairo_status_t st = cairo_surface_write_to_png(surface, app->cfg.render_preview);
    cairo_surface_destroy(surface);
    if (st != CAIRO_STATUS_SUCCESS) {
        fprintf(stderr, "wayland-screensaver: failed to write preview %s: %s\n",
            app->cfg.render_preview, cairo_status_to_string(st));
        return false;
    }
    return true;
}

static bool run_self_test(AppState *app) {
    if (!load_frames(app)) {
        return false;
    }
    const int w = 1920;
    const int h = 1080;
    const double max_dx = fmin(28.0, w * 0.020);
    const double max_dy = fmin(18.0, h * 0.020);
    for (int t = 0; t <= 1200; t += 17) {
        double dx = 0.0, dy = 0.0;
        compute_drift((double)t, 0.7, w, h, &dx, &dy);
        if (!isfinite(dx) || !isfinite(dy) || fabs(dx) > max_dx + 1e-6 || fabs(dy) > max_dy + 1e-6) {
            fprintf(stderr, "wayland-screensaver: self-test drift out of bounds at t=%d\n", t);
            return false;
        }
    }

    refresh_weather_if_needed(app, true);
    bool has_w = weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, time(NULL));

    fprintf(stdout, "wayland-screensaver self-test OK: frames=%zu size=%dx%d bg=#%02x%02x%02x fps=%d clock=%d clock_fmt=%s",
        app->frame_count, app->frame_w, app->frame_h,
        (unsigned)lround(app->cfg.bg.r * 255.0),
        (unsigned)lround(app->cfg.bg.g * 255.0),
        (unsigned)lround(app->cfg.bg.b * 255.0),
        app->cfg.fps, app->cfg.show_clock ? 1 : 0,
        app->cfg.clock_24h ? "24h" : "12h");

    if (has_w) {
        long temp_c_r = round_temp(app->weather.temp_c);
        long temp_f_r = round_temp(to_display_temp(app->weather.temp_c, true));
        if (app->cfg.weather_unit == WEATHER_UNIT_BOTH) {
            fprintf(stdout, " weather=1 temp=%ldC/%ldF code=%d cond=\"%s\" day=%d",
                temp_c_r, temp_f_r, app->weather.weather_code,
                weather_condition_text(app->weather.weather_code),
                app->weather.is_day ? 1 : 0);
        } else {
            bool imp = (app->cfg.weather_unit == WEATHER_UNIT_IMPERIAL);
            fprintf(stdout, " weather=1 temp=%ld%s code=%d cond=\"%s\" day=%d",
                imp ? temp_f_r : temp_c_r, imp ? "F" : "C",
                app->weather.weather_code,
                weather_condition_text(app->weather.weather_code),
                app->weather.is_day ? 1 : 0);
        }
        if (app->weather.has_daily) {
            long hi_c_r = round_temp(app->weather.high_c);
            long lo_c_r = round_temp(app->weather.low_c);
            long hi_f_r = round_temp(to_display_temp(app->weather.high_c, true));
            long lo_f_r = round_temp(to_display_temp(app->weather.low_c, true));
            if (app->cfg.weather_unit == WEATHER_UNIT_BOTH) {
                fprintf(stdout, " high=%ldC/%ldF low=%ldC/%ldF", hi_c_r, hi_f_r, lo_c_r, lo_f_r);
            } else {
                bool imp = (app->cfg.weather_unit == WEATHER_UNIT_IMPERIAL);
                fprintf(stdout, " high=%ld%s low=%ld%s",
                    imp ? hi_f_r : hi_c_r, imp ? "F" : "C",
                    imp ? lo_f_r : lo_c_r, imp ? "F" : "C");
            }
        }
        const char *loc_label = effective_location_label(app);
        if (loc_label) {
            fprintf(stdout, " loc=\"%s\"", loc_label);
        }
    } else {
        fprintf(stdout, " weather=0");
    }
    fprintf(stdout, "\n");
    return true;
}

static char *lock_file_path(void) {
    const char *runtime_dir = g_getenv("XDG_RUNTIME_DIR");
    return g_strdup_printf("%s/wayland-screensaver.lock",
        (runtime_dir && runtime_dir[0] != '\0') ? runtime_dir : "/tmp");
}

static bool pid_is_screensaver(pid_t pid) {
    if (pid <= 1 || pid == getpid()) {
        return false;
    }
    g_autofree char *cmdline_path = g_strdup_printf("/proc/%ld/cmdline", (long)pid);
    int fd = open(cmdline_path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        return false;
    }
    char buf[512];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    close(fd);
    if (n <= 0) {
        return false;
    }
    buf[n] = '\0';
    /* Inspect only argv[0] (first NUL-terminated string) to match both wrapped and unwrapped names. */
    return strstr(buf, "wayland-screensaver") != NULL;
}

static void sleep_ms(long ms) {
    struct timespec ts = { .tv_sec = ms / 1000, .tv_nsec = (ms % 1000) * 1000000L };
    while (nanosleep(&ts, &ts) < 0 && errno == EINTR) {
    }
}

static bool stop_running_instance(void) {
    g_autofree char *path = lock_file_path();
    int fd = open(path, O_RDWR | O_CLOEXEC);
    if (fd < 0) {
        if (errno == ENOENT) {
            return true;
        }
        fprintf(stderr, "wayland-screensaver: failed to open lock file %s: %s\n", path, g_strerror(errno));
        return false;
    }

    if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
        if (ftruncate(fd, 0) != 0) {
            /* Lock is already released on close; ignore truncate failure. */
        }
        close(fd);
        return true;
    }
    if (errno != EWOULDBLOCK && errno != EAGAIN) {
        fprintf(stderr, "wayland-screensaver: failed to lock %s: %s\n", path, g_strerror(errno));
        close(fd);
        return false;
    }

    /* Read holder PID, retrying briefly in case the instance just acquired the flock. */
    pid_t pid = -1;
    for (int attempt = 0; attempt < 10; attempt++) {
        char buf[64];
        ssize_t n = pread(fd, buf, sizeof(buf) - 1, 0);
        if (n > 0) {
            buf[n] = '\0';
            char *end = NULL;
            errno = 0;
            long val = strtol(buf, &end, 10);
            if (errno == 0 && end != buf && val > 1) {
                pid = (pid_t)val;
                break;
            }
        }
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            if (ftruncate(fd, 0) != 0) {
            }
            close(fd);
            return true;
        }
        sleep_ms(10);
    }

    if (pid > 1 && pid_is_screensaver(pid)) {
        (void)kill(pid, SIGTERM);
    }

    bool unlocked = false;
    for (int i = 0; i < 50; i++) {
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
            unlocked = true;
            break;
        }
        sleep_ms(10);
    }

    if (!unlocked && pid > 1 && pid_is_screensaver(pid)) {
        (void)kill(pid, SIGKILL);
        for (int i = 0; i < 10; i++) {
            if (flock(fd, LOCK_EX | LOCK_NB) == 0) {
                unlocked = true;
                break;
            }
            sleep_ms(10);
        }
    }

    if (unlocked) {
        if (ftruncate(fd, 0) != 0) {
        }
    }
    close(fd);
    return true;
}

static int acquire_instance_lock(bool *already_running) {
    *already_running = false;
    g_autofree char *path = lock_file_path();
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (fd < 0) {
        fprintf(stderr, "wayland-screensaver: failed to open lock file %s: %s\n", path, g_strerror(errno));
        return -1;
    }
    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        if (errno == EWOULDBLOCK || errno == EAGAIN) {
            *already_running = true;
            close(fd);
            return -1;
        }
        fprintf(stderr, "wayland-screensaver: failed to lock %s: %s\n", path, g_strerror(errno));
        close(fd);
        return -1;
    }
    if (ftruncate(fd, 0) == 0 && lseek(fd, 0, SEEK_SET) == 0) {
        (void)dprintf(fd, "%ld\n", (long)getpid());
    }
    return fd;
}

static void request_quit(AppState *app) {
    if (app->quitting) {
        return;
    }
    app->quitting = true;
    gtk_main_quit();
}

static bool grace_elapsed(const AppState *app) {
    gint64 elapsed_us = g_get_monotonic_time() - app->start_us;
    return elapsed_us >= (gint64)app->cfg.grace_ms * 1000;
}

static gboolean on_signal(gpointer data) {
    AppState *app = (AppState *)data;
    request_quit(app);
    return G_SOURCE_REMOVE;
}

static void hide_cursor(GtkWidget *widget) {
    GdkWindow *gdk_win = gtk_widget_get_window(widget);
    if (!gdk_win) {
        return;
    }
    GdkDisplay *display = gdk_window_get_display(gdk_win);
    GdkCursor *blank = gdk_cursor_new_for_display(display, GDK_BLANK_CURSOR);
    gdk_window_set_cursor(gdk_win, blank);
    g_object_unref(blank);
}

static void on_realize(GtkWidget *widget, gpointer unused) {
    hide_cursor(widget);
}

static gboolean on_enter_notify(GtkWidget *widget, GdkEventCrossing *event, gpointer unused) {
    hide_cursor(widget);
    return FALSE;
}

static gboolean on_dismiss_event(GtkWidget *widget, GdkEvent *event, gpointer data) {
    AppState *app = (AppState *)data;
    if (!grace_elapsed(app)) {
        return TRUE;
    }
    request_quit(app);
    return TRUE;
}

static gboolean on_motion_notify(GtkWidget *widget, GdkEventMotion *event, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    AppState *app = (AppState *)g_object_get_data(G_OBJECT(ov->window), "app-state");
    if (!app || !grace_elapsed(app)) {
        return TRUE;
    }
    if (!ov->has_pointer_start) {
        ov->has_pointer_start = true;
        ov->start_x = event->x_root;
        ov->start_y = event->y_root;
        return TRUE;
    }
    double dx = event->x_root - ov->start_x;
    double dy = event->y_root - ov->start_y;
    if (dx * dx + dy * dy > 36.0) {
        request_quit(app);
    }
    return TRUE;
}

static const char *QUAD_VERT_SRC =
    "#version 300 es\n"
    "precision mediump float;\n"
    "uniform vec4 u_rect;\n"
    "uniform vec2 u_viewport;\n"
    "out vec2 v_uv;\n"
    "void main() {\n"
    "  vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));\n"
    "  v_uv = corner;\n"
    "  vec2 pos = u_rect.xy + corner * u_rect.zw;\n"
    "  vec2 ndc = (pos / u_viewport) * 2.0 - 1.0;\n"
    "  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);\n"
    "}\n";

static const char *BG_FRAG_SRC =
    "#version 300 es\n"
    "precision highp float;\n"
    "in vec2 v_uv;\n"
    "uniform vec3 u_bg;\n"
    "out vec4 out_color;\n"
    "float ign(vec2 p) {\n"
    "  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));\n"
    "}\n"
    "void main() {\n"
    "  vec2 n = v_uv * 2.0 - 1.0;\n"
    "  float dist = length(n);\n"
    "  float t = clamp((dist - 0.28) / 1.14, 0.0, 1.0);\n"
    "  float s = t * t * (3.0 - 2.0 * t);\n"
    "  float gain = 1.0 - 0.24 * s;\n"
    "  float dither = (ign(gl_FragCoord.xy) + ign(gl_FragCoord.xy + vec2(17.0, 31.0)) - 1.0) / 255.0;\n"
    "  vec3 col = clamp(u_bg * gain + vec3(dither), 0.0, 1.0);\n"
    "  out_color = vec4(col, 1.0);\n"
    "}\n";

static const char *QUAD_FRAG_SRC =
    "#version 300 es\n"
    "precision mediump float;\n"
    "in vec2 v_uv;\n"
    "uniform sampler2D u_tex_a;\n"
    "uniform sampler2D u_tex_b;\n"
    "uniform float u_blend;\n"
    "uniform float u_fade;\n"
    "out vec4 out_color;\n"
    "void main() {\n"
    "  vec4 ca = texture(u_tex_a, v_uv);\n"
    "  vec4 c = (u_blend > 0.001) ? mix(ca, texture(u_tex_b, v_uv), u_blend) : ca;\n"
    "  out_color = c.bgra * u_fade;\n"
    "}\n";

static GLuint compile_shader(GLenum type, const char *src) {
    GLuint sh = glCreateShader(type);
    glShaderSource(sh, 1, &src, NULL);
    glCompileShader(sh);
    GLint ok = 0;
    glGetShaderiv(sh, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[512] = { 0 };
        glGetShaderInfoLog(sh, sizeof(log) - 1, NULL, log);
        fprintf(stderr, "wayland-screensaver: GL shader compile failed: %s\n", log);
        glDeleteShader(sh);
        return 0;
    }
    return sh;
}

static GLuint link_program(const char *vert_src, const char *frag_src) {
    GLuint vs = compile_shader(GL_VERTEX_SHADER, vert_src);
    if (!vs) {
        return 0;
    }
    GLuint fs = compile_shader(GL_FRAGMENT_SHADER, frag_src);
    if (!fs) {
        glDeleteShader(vs);
        return 0;
    }
    GLuint prog = glCreateProgram();
    glAttachShader(prog, vs);
    glAttachShader(prog, fs);
    glLinkProgram(prog);
    glDeleteShader(vs);
    glDeleteShader(fs);

    GLint ok = 0;
    glGetProgramiv(prog, GL_LINK_STATUS, &ok);
    if (!ok) {
        char log[512] = { 0 };
        glGetProgramInfoLog(prog, sizeof(log) - 1, NULL, log);
        fprintf(stderr, "wayland-screensaver: GL program link failed: %s\n", log);
        glDeleteProgram(prog);
        return 0;
    }
    return prog;
}

static GLuint create_linear_tex(void) {
    GLuint tex = 0;
    glGenTextures(1, &tex);
    glBindTexture(GL_TEXTURE_2D, tex);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, GL_CLAMP_TO_EDGE);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, GL_CLAMP_TO_EDGE);
    return tex;
}

static void upload_cairo_surface_to_tex(GLuint tex, cairo_surface_t *surf, bool realloc_storage) {
    cairo_surface_flush(surf);
    const unsigned char *data = cairo_image_surface_get_data(surf);
    int w = cairo_image_surface_get_width(surf);
    int h = cairo_image_surface_get_height(surf);
    int stride = cairo_image_surface_get_stride(surf);

    glBindTexture(GL_TEXTURE_2D, tex);
    glPixelStorei(GL_UNPACK_ALIGNMENT, 4);
    glPixelStorei(GL_UNPACK_ROW_LENGTH, stride / 4);
    if (realloc_storage) {
        glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, data);
    } else {
        glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, w, h, GL_RGBA, GL_UNSIGNED_BYTE, data);
    }
    glPixelStorei(GL_UNPACK_ROW_LENGTH, 0);
}

static gboolean on_frame_tick(GtkWidget *widget, GdkFrameClock *clock, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    AppState *app = (AppState *)g_object_get_data(G_OBJECT(ov->window), "app-state");
    if (!app || app->quitting) {
        ov->tick_id = 0;
        return G_SOURCE_REMOVE;
    }
    refresh_weather_if_needed(app, false);
    ov->frame_time_us = gdk_frame_clock_get_frame_time(clock);
    if (ov->use_gl && ov->gl_area) {
        gtk_gl_area_queue_render(GTK_GL_AREA(ov->gl_area));
    } else if (ov->canvas) {
        gtk_widget_queue_draw(ov->canvas);
    }
    return G_SOURCE_CONTINUE;
}

static gboolean on_draw(GtkWidget *widget, cairo_t *cr, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    AppState *app = (AppState *)g_object_get_data(G_OBJECT(ov->window), "app-state");
    if (!app || app->frame_count == 0) {
        return FALSE;
    }

    const int width = gtk_widget_get_allocated_width(widget);
    const int height = gtk_widget_get_allocated_height(widget);
    if (width <= 0 || height <= 0) {
        return FALSE;
    }

    gint64 now_us = ov->frame_time_us > 0 ? ov->frame_time_us : g_get_monotonic_time();
    double elapsed = (double)(now_us - app->start_us) / 1e6;
    if (elapsed < 0.0) {
        elapsed = 0.0;
    }
    double u = fmin(1.0, elapsed / FADE_IN_SEC);
    double fade = u * u * (3.0 - 2.0 * u);

    double dx = 0.0, dy = 0.0;
    compute_drift(elapsed, ov->phase, width, height, &dx, &dy);

    size_t frame_idx = (size_t)floor(elapsed * (double)app->cfg.fps) % app->frame_count;
    render_scene(cr, app, width, height, frame_idx, fade, dx, dy,
        &ov->bg_cache, &ov->bg_cache_w, &ov->bg_cache_h);
    return FALSE;
}

static gboolean fallback_to_cairo_idle(gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    ov->fallback_idle_id = 0;
    AppState *app = (AppState *)g_object_get_data(G_OBJECT(ov->window), "app-state");
    if (!app || app->quitting || !ov->window) {
        return G_SOURCE_REMOVE;
    }
    if (ov->gl_area) {
        if (ov->tick_id != 0) {
            gtk_widget_remove_tick_callback(ov->gl_area, ov->tick_id);
            ov->tick_id = 0;
        }
        gtk_container_remove(GTK_CONTAINER(ov->window), ov->gl_area);
        ov->gl_area = NULL;
    }
    ov->use_gl = false;
    ov->gl_ready = false;

    GtkWidget *canvas = gtk_drawing_area_new();
    ov->canvas = canvas;
    gtk_container_add(GTK_CONTAINER(ov->window), canvas);
    g_signal_connect(canvas, "draw", G_CALLBACK(on_draw), ov);
    ov->tick_id = gtk_widget_add_tick_callback(canvas, on_frame_tick, ov, NULL);
    gtk_widget_show(canvas);
    return G_SOURCE_REMOVE;
}

static void on_gl_unrealize(GtkWidget *widget, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    if (!ov->gl_ready) {
        return;
    }
    gtk_gl_area_make_current(GTK_GL_AREA(widget));
    if (gtk_gl_area_get_error(GTK_GL_AREA(widget)) == NULL) {
        if (ov->tex_a) glDeleteTextures(1, &ov->tex_a);
        if (ov->tex_b) glDeleteTextures(1, &ov->tex_b);
        if (ov->tex_tele) glDeleteTextures(1, &ov->tex_tele);
        if (ov->vao) glDeleteVertexArrays(1, &ov->vao);
        if (ov->prog_bg) glDeleteProgram(ov->prog_bg);
        if (ov->prog_quad) glDeleteProgram(ov->prog_quad);
    }
    ov->tex_a = ov->tex_b = ov->tex_tele = ov->vao = ov->prog_bg = ov->prog_quad = 0;
    ov->uploaded_a = ov->uploaded_b = -1;
    ov->gl_ready = false;
}

static void on_gl_realize(GtkWidget *widget, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    GtkGLArea *area = GTK_GL_AREA(widget);
    gtk_gl_area_make_current(area);
    GError *err = gtk_gl_area_get_error(area);
    if (err != NULL) {
        fprintf(stderr, "wayland-screensaver: GtkGLArea unavailable (%s); falling back to Cairo\n", err->message);
        if (ov->fallback_idle_id == 0) {
            ov->fallback_idle_id = g_idle_add(fallback_to_cairo_idle, ov);
        }
        return;
    }

    ov->prog_bg = link_program(QUAD_VERT_SRC, BG_FRAG_SRC);
    ov->prog_quad = link_program(QUAD_VERT_SRC, QUAD_FRAG_SRC);
    if (!ov->prog_bg || !ov->prog_quad) {
        if (ov->prog_bg) glDeleteProgram(ov->prog_bg);
        if (ov->prog_quad) glDeleteProgram(ov->prog_quad);
        ov->prog_bg = ov->prog_quad = 0;
        fprintf(stderr, "wayland-screensaver: GL shader initialization failed; falling back to Cairo\n");
        if (ov->fallback_idle_id == 0) {
            ov->fallback_idle_id = g_idle_add(fallback_to_cairo_idle, ov);
        }
        return;
    }

    glGenVertexArrays(1, &ov->vao);
    ov->tex_a = create_linear_tex();
    ov->tex_b = create_linear_tex();
    ov->tex_tele = create_linear_tex();
    ov->uploaded_a = -1;
    ov->uploaded_b = -1;
    ov->tele_min = -1;
    ov->gl_ready = true;
}

static void update_telemetry_texture_if_needed(MonitorOverlay *ov, const AppState *app,
    int viewport_w, int viewport_h, int scale_factor, int tele_w, int tele_h, double ui_scale) {
    time_t now = time(NULL);
    struct tm tm_now;
    if (!localtime_r(&now, &tm_now)) {
        return;
    }
    bool need = (ov->tele_w != tele_w || ov->tele_h != tele_h || ov->tele_scale != scale_factor ||
                 ov->tele_year != tm_now.tm_year || ov->tele_yday != tm_now.tm_yday ||
                 ov->tele_hour != tm_now.tm_hour || ov->tele_min != tm_now.tm_min ||
                 ov->tele_weather_gen != app->weather_gen);
    if (!need) {
        return;
    }

    bool size_changed = (ov->tele_w != tele_w || ov->tele_h != tele_h || ov->tele_scale != scale_factor);
    int px_w = tele_w * scale_factor;
    int px_h = tele_h * scale_factor;
    cairo_surface_t *surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, px_w, px_h);
    if (cairo_surface_status(surf) != CAIRO_STATUS_SUCCESS) {
        cairo_surface_destroy(surf);
        return;
    }
    cairo_surface_set_device_scale(surf, (double)scale_factor, (double)scale_factor);
    cairo_t *cr = cairo_create(surf);
    cairo_set_operator(cr, CAIRO_OPERATOR_CLEAR);
    cairo_paint(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
    draw_ambient_telemetry(cr, app, tele_w / 2.0, 8.0 * ui_scale, viewport_w, viewport_h, 1.0);
    cairo_destroy(cr);

    upload_cairo_surface_to_tex(ov->tex_tele, surf, size_changed);
    cairo_surface_destroy(surf);

    ov->tele_w = tele_w;
    ov->tele_h = tele_h;
    ov->tele_scale = scale_factor;
    ov->tele_year = tm_now.tm_year;
    ov->tele_yday = tm_now.tm_yday;
    ov->tele_hour = tm_now.tm_hour;
    ov->tele_min = tm_now.tm_min;
    ov->tele_weather_gen = app->weather_gen;
}

static gboolean on_gl_render(GtkGLArea *area, GdkGLContext *context, gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    AppState *app = (AppState *)g_object_get_data(G_OBJECT(ov->window), "app-state");
    if (!app || app->frame_count == 0 || !ov->gl_ready) {
        return FALSE;
    }

    int width = gtk_widget_get_allocated_width(GTK_WIDGET(area));
    int height = gtk_widget_get_allocated_height(GTK_WIDGET(area));
    int scale_factor = gtk_widget_get_scale_factor(GTK_WIDGET(area));
    if (scale_factor < 1) {
        scale_factor = 1;
    }
    if (width <= 0 || height <= 0) {
        return FALSE;
    }

    gint64 now_us = ov->frame_time_us > 0 ? ov->frame_time_us : g_get_monotonic_time();
    double elapsed = (double)(now_us - app->start_us) / 1e6;
    if (elapsed < 0.0) {
        elapsed = 0.0;
    }
    double u = fmin(1.0, elapsed / FADE_IN_SEC);
    double fade = u * u * (3.0 - 2.0 * u);

    double dx = 0.0, dy = 0.0;
    compute_drift(elapsed, ov->phase, width, height, &dx, &dy);

    double fpos = fmod(elapsed * (double)app->cfg.fps, (double)app->frame_count);
    if (fpos < 0.0) {
        fpos += (double)app->frame_count;
    }
    int idx_a = (int)floor(fpos) % (int)app->frame_count;
    int idx_b = (idx_a + 1) % (int)app->frame_count;
    float blend = (float)(fpos - floor(fpos));

    /* Ping-pong frame textures so advancing 1 frame only uploads 1 PNG surface. */
    if (ov->uploaded_b == idx_a) {
        GLuint tmp_tex = ov->tex_a;
        ov->tex_a = ov->tex_b;
        ov->tex_b = tmp_tex;
        int tmp_idx = ov->uploaded_a;
        ov->uploaded_a = ov->uploaded_b;
        ov->uploaded_b = tmp_idx;
    }
    if (ov->uploaded_a != idx_a) {
        bool realloc_a = (ov->uploaded_a < 0);
        upload_cairo_surface_to_tex(ov->tex_a, app->frames[idx_a], realloc_a);
        ov->uploaded_a = idx_a;
    }
    if (ov->uploaded_b != idx_b) {
        bool realloc_b = (ov->uploaded_b < 0);
        upload_cairo_surface_to_tex(ov->tex_b, app->frames[idx_b], realloc_b);
        ov->uploaded_b = idx_b;
    }

    bool has_telemetry = app->cfg.show_clock ||
        weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, time(NULL));

    double scale = fmin(1.0, (width * 0.78) / (double)app->frame_w);
    double max_h_scale = (height * (has_telemetry ? 0.50 : 0.72)) / (double)app->frame_h;
    scale = fmin(scale, max_h_scale);
    if (scale <= 0.05) {
        scale = 0.05;
    }
    double draw_w = app->frame_w * scale;
    double draw_h = app->frame_h * scale;
    double ui_scale = fmax(0.78, fmin(1.30, fmin(width / 1550.0, height / 920.0)));
    double shift_up = has_telemetry ? (58.0 * ui_scale) : 0.0;
    double cx = width / 2.0 + dx;
    double cy = height / 2.0 + dy - shift_up;
    double ox = cx - draw_w / 2.0;
    double oy = cy - draw_h / 2.0;

    glViewport(0, 0, width * scale_factor, height * scale_factor);
    glBindVertexArray(ov->vao);

    /* 1. Dithered radial-vignette background on GPU */
    glDisable(GL_BLEND);
    glUseProgram(ov->prog_bg);
    glUniform4f(glGetUniformLocation(ov->prog_bg, "u_rect"), 0.0f, 0.0f, (float)width, (float)height);
    glUniform2f(glGetUniformLocation(ov->prog_bg, "u_viewport"), (float)width, (float)height);
    glUniform3f(glGetUniformLocation(ov->prog_bg, "u_bg"),
        (float)app->cfg.bg.r, (float)app->cfg.bg.g, (float)app->cfg.bg.b);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);

    /* 2. Interpolated embossed wordmark quad */
    glEnable(GL_BLEND);
    glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA);
    glUseProgram(ov->prog_quad);
    glUniform2f(glGetUniformLocation(ov->prog_quad, "u_viewport"), (float)width, (float)height);
    glUniform1i(glGetUniformLocation(ov->prog_quad, "u_tex_a"), 0);
    glUniform1i(glGetUniformLocation(ov->prog_quad, "u_tex_b"), 1);

    glActiveTexture(GL_TEXTURE0);
    glBindTexture(GL_TEXTURE_2D, ov->tex_a);
    glActiveTexture(GL_TEXTURE1);
    glBindTexture(GL_TEXTURE_2D, ov->tex_b);
    glUniform4f(glGetUniformLocation(ov->prog_quad, "u_rect"),
        (float)ox, (float)oy, (float)draw_w, (float)draw_h);
    glUniform1f(glGetUniformLocation(ov->prog_quad, "u_blend"), blend);
    glUniform1f(glGetUniformLocation(ov->prog_quad, "u_fade"), (float)fade);
    glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);

    /* 3. Cached HiDPI clock + weather telemetry quad */
    if (has_telemetry) {
        int tele_w = (int)fmin((double)width, ceil(1100.0 * ui_scale));
        int tele_h = (int)fmin((double)height, ceil(300.0 * ui_scale));
        if (tele_w > 0 && tele_h > 0) {
            update_telemetry_texture_if_needed(ov, app, width, height, scale_factor,
                tele_w, tele_h, ui_scale);
            if (ov->tele_w > 0 && ov->tele_h > 0) {
                glActiveTexture(GL_TEXTURE0);
                glBindTexture(GL_TEXTURE_2D, ov->tex_tele);
                glActiveTexture(GL_TEXTURE1);
                glBindTexture(GL_TEXTURE_2D, ov->tex_tele);
                glUniform4f(glGetUniformLocation(ov->prog_quad, "u_rect"),
                    (float)(cx - (double)ov->tele_w / 2.0),
                    (float)(oy + draw_h + 10.0 * ui_scale),
                    (float)ov->tele_w, (float)ov->tele_h);
                glUniform1f(glGetUniformLocation(ov->prog_quad, "u_blend"), 0.0f);
                glUniform1f(glGetUniformLocation(ov->prog_quad, "u_fade"), (float)fade);
                glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
            }
        }
    }

    glBindVertexArray(0);
    return TRUE;
}

static void add_monitor_overlay(AppState *app, GdkMonitor *monitor) {
    for (guint i = 0; i < app->overlays->len; i++) {
        MonitorOverlay *existing = g_ptr_array_index(app->overlays, i);
        if (existing->monitor == monitor) {
            return;
        }
    }

    MonitorOverlay *ov = g_new0(MonitorOverlay, 1);
    ov->monitor = g_object_ref(monitor);
    ov->phase = (double)app->overlays->len * 1.1;
    ov->use_gl = true;
    ov->uploaded_a = -1;
    ov->uploaded_b = -1;
    ov->tele_min = -1;

    GtkWidget *win = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    ov->window = win;
    g_object_set_data(G_OBJECT(win), "app-state", app);
    gtk_window_set_decorated(GTK_WINDOW(win), FALSE);
    gtk_widget_set_app_paintable(win, TRUE);

    gtk_layer_init_for_window(GTK_WINDOW(win));
    gtk_layer_set_namespace(GTK_WINDOW(win), "wayland-screensaver");
    gtk_layer_set_layer(GTK_WINDOW(win), GTK_LAYER_SHELL_LAYER_OVERLAY);
    gtk_layer_set_monitor(GTK_WINDOW(win), monitor);
    gtk_layer_set_exclusive_zone(GTK_WINDOW(win), -1);
    gtk_layer_set_anchor(GTK_WINDOW(win), GTK_LAYER_SHELL_EDGE_TOP, TRUE);
    gtk_layer_set_anchor(GTK_WINDOW(win), GTK_LAYER_SHELL_EDGE_BOTTOM, TRUE);
    gtk_layer_set_anchor(GTK_WINDOW(win), GTK_LAYER_SHELL_EDGE_LEFT, TRUE);
    gtk_layer_set_anchor(GTK_WINDOW(win), GTK_LAYER_SHELL_EDGE_RIGHT, TRUE);
    gtk_layer_set_keyboard_mode(GTK_WINDOW(win), GTK_LAYER_SHELL_KEYBOARD_MODE_EXCLUSIVE);

    gtk_widget_add_events(win,
        GDK_KEY_PRESS_MASK |
        GDK_POINTER_MOTION_MASK |
        GDK_BUTTON_PRESS_MASK |
        GDK_SCROLL_MASK |
        GDK_TOUCH_MASK |
        GDK_ENTER_NOTIFY_MASK);

    GtkWidget *gl_area = gtk_gl_area_new();
    ov->gl_area = gl_area;
    gtk_gl_area_set_use_es(GTK_GL_AREA(gl_area), TRUE);
    gtk_gl_area_set_required_version(GTK_GL_AREA(gl_area), 3, 0);
    gtk_gl_area_set_has_alpha(GTK_GL_AREA(gl_area), FALSE);
    gtk_gl_area_set_has_depth_buffer(GTK_GL_AREA(gl_area), FALSE);
    gtk_gl_area_set_has_stencil_buffer(GTK_GL_AREA(gl_area), FALSE);
    gtk_gl_area_set_auto_render(GTK_GL_AREA(gl_area), TRUE);
    gtk_widget_set_can_focus(gl_area, FALSE);
    gtk_container_add(GTK_CONTAINER(win), gl_area);

    g_signal_connect(win, "realize", G_CALLBACK(on_realize), NULL);
    g_signal_connect(win, "enter-notify-event", G_CALLBACK(on_enter_notify), NULL);
    g_signal_connect(win, "key-press-event", G_CALLBACK(on_dismiss_event), app);
    g_signal_connect(win, "button-press-event", G_CALLBACK(on_dismiss_event), app);
    g_signal_connect(win, "scroll-event", G_CALLBACK(on_dismiss_event), app);
    g_signal_connect(win, "touch-event", G_CALLBACK(on_dismiss_event), app);
    g_signal_connect(win, "motion-notify-event", G_CALLBACK(on_motion_notify), ov);
    g_signal_connect(gl_area, "realize", G_CALLBACK(on_gl_realize), ov);
    g_signal_connect(gl_area, "unrealize", G_CALLBACK(on_gl_unrealize), ov);
    g_signal_connect(gl_area, "render", G_CALLBACK(on_gl_render), ov);
    ov->tick_id = gtk_widget_add_tick_callback(gl_area, on_frame_tick, ov, NULL);

    g_ptr_array_add(app->overlays, ov);
    gtk_widget_show_all(win);
}

static void free_overlay(gpointer data) {
    MonitorOverlay *ov = (MonitorOverlay *)data;
    if (ov->fallback_idle_id != 0) {
        g_source_remove(ov->fallback_idle_id);
        ov->fallback_idle_id = 0;
    }
    if (ov->tick_id != 0) {
        GtkWidget *target = ov->use_gl ? ov->gl_area : ov->canvas;
        if (target) {
            gtk_widget_remove_tick_callback(target, ov->tick_id);
        }
        ov->tick_id = 0;
    }
    free_bg_cache(&ov->bg_cache, &ov->bg_cache_w, &ov->bg_cache_h);
    if (ov->window) {
        gtk_widget_destroy(ov->window);
        ov->window = NULL;
    }
    if (ov->monitor) {
        g_object_unref(ov->monitor);
        ov->monitor = NULL;
    }
    g_free(ov);
}

static void on_monitor_added(GdkDisplay *display, GdkMonitor *monitor, gpointer data) {
    AppState *app = (AppState *)data;
    if (!app->quitting) {
        add_monitor_overlay(app, monitor);
    }
}

static void on_monitor_removed(GdkDisplay *display, GdkMonitor *monitor, gpointer data) {
    AppState *app = (AppState *)data;
    for (guint i = 0; i < app->overlays->len; i++) {
        MonitorOverlay *ov = g_ptr_array_index(app->overlays, i);
        if (ov->monitor == monitor) {
            g_ptr_array_remove_index(app->overlays, i);
            break;
        }
    }
}

typedef struct {
    char *path;
    int listen_fd;
    int width;
    int height;
    size_t frame_bytes;
    cairo_surface_t *bg_cache;
    int bg_cache_w;
    int bg_cache_h;
    cairo_surface_t *base_surf;
    uint8_t *base_rgba;
    cairo_surface_t *logo_surf;
    int logo_surf_w;
    int logo_surf_h;
    uint64_t base_gen;
    uint64_t logo_base_gen;
    size_t logo_frame_idx;
    bool logo_valid;
    int base_year;
    int base_yday;
    int base_hour;
    int base_min;
    uint64_t base_weather_gen;
    double drift_phase;
    double ox;
    double oy;
    double scale;
    int dirty_x;
    int dirty_y;
    int dirty_w;
    int dirty_h;
} StreamProfile;

typedef struct {
    bool active;
    int fd;
    StreamProfile *profile;
    bool hello_received;
    bool buffers_sent;
    bool pending_request;
    int buf_fds[2];
    uint8_t *buf_maps[2];
    size_t buf_size;
    uint64_t buf_base_gen[2];
    int last_sent_buf;
    gint64 next_frame_us;
} StreamClient;

static uint32_t ps_read_le32(const uint8_t *b) {
    return (uint32_t)b[0] | ((uint32_t)b[1] << 8U) | ((uint32_t)b[2] << 16U) | ((uint32_t)b[3] << 24U);
}

static void ps_write_le32(uint8_t *b, uint32_t v) {
    b[0] = (uint8_t)(v & 0xFFU);
    b[1] = (uint8_t)((v >> 8U) & 0xFFU);
    b[2] = (uint8_t)((v >> 16U) & 0xFFU);
    b[3] = (uint8_t)((v >> 24U) & 0xFFU);
}

static bool ps_send_msg(int fd, const uint8_t *data, size_t len, int attach_fd) {
    struct iovec iov = { .iov_base = (void *)data, .iov_len = len };
    struct msghdr msg;
    memset(&msg, 0, sizeof(msg));
    msg.msg_iov = &iov;
    msg.msg_iovlen = 1;

    char ctrl[CMSG_SPACE(sizeof(int))];
    if (attach_fd >= 0) {
        memset(ctrl, 0, sizeof(ctrl));
        msg.msg_control = ctrl;
        msg.msg_controllen = sizeof(ctrl);
        struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
        cmsg->cmsg_level = SOL_SOCKET;
        cmsg->cmsg_type = SCM_RIGHTS;
        cmsg->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(cmsg), &attach_fd, sizeof(int));
    }

    ssize_t sent = sendmsg(fd, &msg, MSG_DONTWAIT | MSG_NOSIGNAL);
    return sent == (ssize_t)len;
}

static void ps_swizzle_argb_to_rgba(cairo_surface_t *src, uint8_t *dst, int dst_w, int dst_x, int dst_y) {
    cairo_surface_flush(src);
    int w = cairo_image_surface_get_width(src);
    int h = cairo_image_surface_get_height(src);
    int stride = cairo_image_surface_get_stride(src);
    const uint8_t *raw = cairo_image_surface_get_data(src);

    for (int row = 0; row < h; row++) {
        const uint32_t *srow = (const uint32_t *)(raw + (size_t)row * (size_t)stride);
        uint8_t *drow = dst + ((size_t)(dst_y + row) * (size_t)dst_w + (size_t)dst_x) * 4U;
        for (int col = 0; col < w; col++) {
            uint32_t px = srow[col];
            drow[col * 4 + 0] = (uint8_t)((px >> 16U) & 0xFFU);
            drow[col * 4 + 1] = (uint8_t)((px >> 8U) & 0xFFU);
            drow[col * 4 + 2] = (uint8_t)(px & 0xFFU);
            drow[col * 4 + 3] = 0xFFU;
        }
    }
}

static void ps_free_profile(StreamProfile *p) {
    if (p->listen_fd >= 0) {
        close(p->listen_fd);
        p->listen_fd = -1;
    }
    if (p->path) {
        unlink(p->path);
        g_free(p->path);
        p->path = NULL;
    }
    if (p->logo_surf) {
        cairo_surface_destroy(p->logo_surf);
        p->logo_surf = NULL;
    }
    if (p->base_surf) {
        cairo_surface_destroy(p->base_surf);
        p->base_surf = NULL;
    }
    g_free(p->base_rgba);
    p->base_rgba = NULL;
    free_bg_cache(&p->bg_cache, &p->bg_cache_w, &p->bg_cache_h);
}

static void ps_close_client(StreamClient *c) {
    for (int i = 0; i < 2; i++) {
        if (c->buf_maps[i] && c->buf_maps[i] != MAP_FAILED) {
            munmap(c->buf_maps[i], c->buf_size);
        }
        c->buf_maps[i] = NULL;
        if (c->buf_fds[i] >= 0) {
            close(c->buf_fds[i]);
            c->buf_fds[i] = -1;
        }
    }
    if (c->fd >= 0) {
        close(c->fd);
        c->fd = -1;
    }
    c->active = false;
    c->profile = NULL;
    c->hello_received = false;
    c->buffers_sent = false;
    c->pending_request = false;
    c->buf_size = 0;
    c->buf_base_gen[0] = 0;
    c->buf_base_gen[1] = 0;
    c->last_sent_buf = -1;
    c->next_frame_us = 0;
}

static bool ps_alloc_and_send_buffers(StreamClient *c) {
    StreamProfile *p = c->profile;
    c->buf_size = p->frame_bytes;
    for (int i = 0; i < 2; i++) {
        int mfd = memfd_create("wayland-screensaver", MFD_CLOEXEC | MFD_ALLOW_SEALING);
        if (mfd < 0) {
            return false;
        }
        if (ftruncate(mfd, (off_t)c->buf_size) != 0) {
            close(mfd);
            return false;
        }
        if (fcntl(mfd, F_ADD_SEALS, F_SEAL_SHRINK) != 0) {
            close(mfd);
            return false;
        }
        uint8_t *map = mmap(NULL, c->buf_size, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
        if (map == MAP_FAILED) {
            close(mfd);
            return false;
        }
        c->buf_fds[i] = mfd;
        c->buf_maps[i] = map;
        c->buf_base_gen[i] = 0;

        uint8_t msg[16];
        ps_write_le32(msg + 0, PS_MSG_BUFFER);
        ps_write_le32(msg + 4, (uint32_t)i);
        ps_write_le32(msg + 8, (uint32_t)p->width);
        ps_write_le32(msg + 12, (uint32_t)p->height);
        if (!ps_send_msg(c->fd, msg, sizeof(msg), mfd)) {
            return false;
        }
    }
    c->buffers_sent = true;
    return true;
}

static bool ps_ensure_profile_base(StreamProfile *p, const AppState *app, gint64 now_us) {
    time_t now = time(NULL);
    struct tm tm_now;
    if (!localtime_r(&now, &tm_now)) {
        return false;
    }
    bool need = (p->base_gen == 0 ||
                 p->base_year != tm_now.tm_year || p->base_yday != tm_now.tm_yday ||
                 p->base_hour != tm_now.tm_hour || p->base_min != tm_now.tm_min ||
                 p->base_weather_gen != app->weather_gen);
    if (!need) {
        return true;
    }

    if (!p->base_surf) {
        p->base_surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, p->width, p->height);
        if (cairo_surface_status(p->base_surf) != CAIRO_STATUS_SUCCESS) {
            cairo_surface_destroy(p->base_surf);
            p->base_surf = NULL;
            return false;
        }
    }
    if (!p->base_rgba) {
        p->base_rgba = g_malloc(p->frame_bytes);
    }

    double elapsed = (double)(now_us - app->start_us) / 1e6;
    if (elapsed < 0.0) {
        elapsed = 0.0;
    }
    double dx = 0.0, dy = 0.0;
    compute_drift(elapsed, p->drift_phase, p->width, p->height, &dx, &dy);

    bool has_telemetry = app->cfg.show_clock ||
        weather_is_fresh(&app->weather, app->cfg.weather_max_age_sec, now);

    double scale = fmin(1.0, (p->width * 0.78) / (double)app->frame_w);
    double max_h_scale = (p->height * (has_telemetry ? 0.50 : 0.72)) / (double)app->frame_h;
    scale = fmin(scale, max_h_scale);
    if (scale <= 0.05) {
        scale = 0.05;
    }
    double draw_w = app->frame_w * scale;
    double draw_h = app->frame_h * scale;
    double ui_scale = fmax(0.78, fmin(1.30, fmin(p->width / 1550.0, p->height / 920.0)));
    double shift_up = has_telemetry ? (58.0 * ui_scale) : 0.0;
    double cx = p->width / 2.0 + dx;
    double cy = p->height / 2.0 + dy - shift_up;
    double ox = cx - draw_w / 2.0;
    double oy = cy - draw_h / 2.0;

    int x0 = (int)floor(ox) - 1;
    int y0 = (int)floor(oy) - 1;
    int x1 = (int)ceil(ox + draw_w) + 1;
    int y1 = (int)ceil(oy + draw_h) + 1;
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > p->width) x1 = p->width;
    if (y1 > p->height) y1 = p->height;

    p->scale = scale;
    p->ox = ox;
    p->oy = oy;
    p->dirty_x = x0;
    p->dirty_y = y0;
    p->dirty_w = x1 - x0;
    p->dirty_h = y1 - y0;

    cairo_t *cr = cairo_create(p->base_surf);
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_surface_t *bg = ensure_bg_cache(app->cfg.bg, &p->bg_cache, &p->bg_cache_w, &p->bg_cache_h,
        p->width, p->height);
    if (bg) {
        cairo_set_source_surface(cr, bg, 0.0, 0.0);
        cairo_paint(cr);
    } else {
        cairo_set_source_rgb(cr, app->cfg.bg.r, app->cfg.bg.g, app->cfg.bg.b);
        cairo_paint(cr);
    }
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
    if (has_telemetry) {
        draw_ambient_telemetry(cr, app, cx, oy + draw_h + 18.0 * ui_scale, p->width, p->height, 1.0);
    }
    cairo_destroy(cr);

    ps_swizzle_argb_to_rgba(p->base_surf, p->base_rgba, p->width, 0, 0);

    p->base_gen++;
    if (p->base_gen == 0) {
        p->base_gen = 1;
    }
    p->logo_valid = false;
    p->base_year = tm_now.tm_year;
    p->base_yday = tm_now.tm_yday;
    p->base_hour = tm_now.tm_hour;
    p->base_min = tm_now.tm_min;
    p->base_weather_gen = app->weather_gen;
    return true;
}

static bool ps_render_logo_patch(StreamProfile *p, const AppState *app, size_t frame_idx) {
    if (p->dirty_w <= 0 || p->dirty_h <= 0) {
        return false;
    }
    if (p->logo_valid && p->logo_base_gen == p->base_gen && p->logo_frame_idx == frame_idx) {
        return true;
    }
    if (!p->logo_surf || p->logo_surf_w != p->dirty_w || p->logo_surf_h != p->dirty_h) {
        if (p->logo_surf) {
            cairo_surface_destroy(p->logo_surf);
        }
        p->logo_surf = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, p->dirty_w, p->dirty_h);
        if (cairo_surface_status(p->logo_surf) != CAIRO_STATUS_SUCCESS) {
            cairo_surface_destroy(p->logo_surf);
            p->logo_surf = NULL;
            p->logo_surf_w = 0;
            p->logo_surf_h = 0;
            return false;
        }
        p->logo_surf_w = p->dirty_w;
        p->logo_surf_h = p->dirty_h;
    }

    cairo_t *cr = cairo_create(p->logo_surf);
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_surface(cr, p->base_surf, -(double)p->dirty_x, -(double)p->dirty_y);
    cairo_paint(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);

    cairo_surface_t *frame = app->frames[frame_idx % app->frame_count];
    cairo_translate(cr, p->ox - (double)p->dirty_x, p->oy - (double)p->dirty_y);
    cairo_scale(cr, p->scale, p->scale);
    cairo_set_source_surface(cr, frame, 0.0, 0.0);
    cairo_pattern_set_filter(cairo_get_source(cr), CAIRO_FILTER_BILINEAR);
    cairo_paint(cr);
    cairo_destroy(cr);

    p->logo_valid = true;
    p->logo_base_gen = p->base_gen;
    p->logo_frame_idx = frame_idx;
    return true;
}

static bool ps_handle_client_input(StreamClient *c) {
    for (int i = 0; i < PS_MAX_MESSAGES_PER_DISPATCH; i++) {
        uint8_t buf[32];
        ssize_t n = recv(c->fd, buf, sizeof(buf), MSG_DONTWAIT);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
                return true;
            }
            return false;
        }
        if (n == 0) {
            return false;
        }
        if (n != 8) {
            return false;
        }
        uint32_t type = ps_read_le32(buf + 0);
        uint32_t arg = ps_read_le32(buf + 4);
        if (type == PS_MSG_HELLO) {
            if (arg != PS_PROTO_VERSION || c->hello_received) {
                return false;
            }
            c->hello_received = true;
            if (!ps_alloc_and_send_buffers(c)) {
                return false;
            }
        } else if (type == PS_MSG_REQUEST) {
            if (!c->hello_received || !c->buffers_sent || arg != 0 || c->pending_request) {
                return false;
            }
            c->pending_request = true;
        } else {
            return false;
        }
    }
    return true;
}

static bool ps_open_listener(StreamProfile *p, const StreamSocketSpec *spec, double phase) {
    memset(p, 0, sizeof(*p));
    p->listen_fd = -1;
    p->path = g_strdup(spec->path);
    p->width = spec->width;
    p->height = spec->height;
    p->frame_bytes = (size_t)spec->width * (size_t)spec->height * 4U;
    p->drift_phase = phase;

    g_autofree char *parent = g_path_get_dirname(p->path);
    if (g_mkdir_with_parents(parent, 0700) != 0) {
        fprintf(stderr, "wayland-screensaver: failed to create socket dir %s: %s\n", parent, g_strerror(errno));
        return false;
    }
    struct stat pst;
    if (lstat(parent, &pst) != 0 || !S_ISDIR(pst.st_mode) || pst.st_uid != geteuid()) {
        fprintf(stderr, "wayland-screensaver: unsafe socket dir %s (must be own non-symlink directory)\n", parent);
        return false;
    }
    if ((pst.st_mode & 0777) != 0700 && chmod(parent, 0700) != 0) {
        fprintf(stderr, "wayland-screensaver: chmod(0700, %s) failed: %s\n", parent, g_strerror(errno));
        return false;
    }

    struct stat sst;
    if (lstat(p->path, &sst) == 0) {
        if (!S_ISSOCK(sst.st_mode)) {
            fprintf(stderr, "wayland-screensaver: refusing to unlink non-socket path %s\n", p->path);
            return false;
        }
        if (unlink(p->path) != 0) {
            fprintf(stderr, "wayland-screensaver: unlink(%s) failed: %s\n", p->path, g_strerror(errno));
            return false;
        }
    } else if (errno != ENOENT) {
        fprintf(stderr, "wayland-screensaver: lstat(%s) failed: %s\n", p->path, g_strerror(errno));
        return false;
    }

    int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        fprintf(stderr, "wayland-screensaver: socket() failed: %s\n", g_strerror(errno));
        return false;
    }

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, p->path, strlen(p->path) + 1);

    mode_t old_umask = umask(0077);
    int bind_rc = bind(fd, (const struct sockaddr *)&addr, sizeof(addr));
    int bind_err = errno;
    umask(old_umask);
    if (bind_rc != 0) {
        fprintf(stderr, "wayland-screensaver: bind(%s) failed: %s\n", p->path, g_strerror(bind_err));
        close(fd);
        return false;
    }
    if (chmod(p->path, 0600) != 0) {
        fprintf(stderr, "wayland-screensaver: chmod(%s) failed: %s\n", p->path, g_strerror(errno));
        close(fd);
        unlink(p->path);
        return false;
    }
    if (listen(fd, 16) != 0) {
        fprintf(stderr, "wayland-screensaver: listen(%s) failed: %s\n", p->path, g_strerror(errno));
        close(fd);
        unlink(p->path);
        return false;
    }

    p->listen_fd = fd;
    return true;
}

static bool run_pixel_stream_server(AppState *app, int sig_fd) {
    signal(SIGPIPE, SIG_IGN);

    StreamProfile profiles[MAX_STREAM_SOCKETS];
    size_t n_profiles = app->cfg.stream_socket_count;
    bool ok = true;
    for (size_t i = 0; i < n_profiles; i++) {
        if (!ps_open_listener(&profiles[i], &app->cfg.stream_sockets[i], (double)i * 1.1)) {
            for (size_t j = 0; j < i; j++) {
                ps_free_profile(&profiles[j]);
            }
            return false;
        }
    }

    StreamClient clients[MAX_STREAM_CLIENTS];
    for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
        memset(&clients[i], 0, sizeof(clients[i]));
        clients[i].fd = -1;
        clients[i].buf_fds[0] = -1;
        clients[i].buf_fds[1] = -1;
        clients[i].last_sent_buf = -1;
    }

    app->start_us = g_get_monotonic_time();
    const gint64 frame_interval_us = 1000000LL / (gint64)app->cfg.fps;
    bool running = true;

    while (running) {
        gint64 now_us = g_get_monotonic_time();
        int timeout_ms = -1;
        for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
            if (!clients[i].active || !clients[i].pending_request) {
                continue;
            }
            if (clients[i].next_frame_us <= now_us) {
                timeout_ms = 0;
                break;
            }
            gint64 wait_us = clients[i].next_frame_us - now_us;
            int wait_ms = (int)((wait_us + 999) / 1000);
            if (wait_ms < 1) {
                wait_ms = 1;
            }
            if (timeout_ms < 0 || wait_ms < timeout_ms) {
                timeout_ms = wait_ms;
            }
        }

        struct pollfd pfds[1 + MAX_STREAM_SOCKETS + MAX_STREAM_CLIENTS];
        int client_map[1 + MAX_STREAM_SOCKETS + MAX_STREAM_CLIENTS];
        nfds_t nfds = 0;

        pfds[nfds].fd = sig_fd;
        pfds[nfds].events = POLLIN;
        client_map[nfds] = -1;
        nfds++;

        nfds_t listen_start = nfds;
        for (size_t i = 0; i < n_profiles; i++) {
            pfds[nfds].fd = profiles[i].listen_fd;
            pfds[nfds].events = POLLIN;
            client_map[nfds] = (int)i;
            nfds++;
        }

        nfds_t client_start = nfds;
        for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
            if (!clients[i].active) {
                continue;
            }
            pfds[nfds].fd = clients[i].fd;
            pfds[nfds].events = POLLIN;
            client_map[nfds] = (int)i;
            nfds++;
        }

        int pr = poll(pfds, nfds, timeout_ms);
        if (pr < 0) {
            if (errno == EINTR) {
                continue;
            }
            fprintf(stderr, "wayland-screensaver: poll() failed: %s\n", g_strerror(errno));
            ok = false;
            break;
        }

        if (pfds[0].revents & POLLIN) {
            struct signalfd_siginfo si;
            while (read(sig_fd, &si, sizeof(si)) > 0) {
            }
            running = false;
            break;
        }

        for (nfds_t idx = listen_start; idx < client_start; idx++) {
            if (!(pfds[idx].revents & POLLIN)) {
                continue;
            }
            StreamProfile *p = &profiles[client_map[idx]];
            for (;;) {
                int cfd = accept4(p->listen_fd, NULL, NULL, SOCK_NONBLOCK | SOCK_CLOEXEC);
                if (cfd < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
                        break;
                    }
                    break;
                }
                struct ucred cred;
                socklen_t cred_len = sizeof(cred);
                if (getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 || cred.uid != geteuid()) {
                    close(cfd);
                    continue;
                }
                int slot = -1;
                for (int s = 0; s < MAX_STREAM_CLIENTS; s++) {
                    if (!clients[s].active) {
                        slot = s;
                        break;
                    }
                }
                if (slot < 0) {
                    close(cfd);
                    continue;
                }
                clients[slot].active = true;
                clients[slot].fd = cfd;
                clients[slot].profile = p;
                clients[slot].hello_received = false;
                clients[slot].buffers_sent = false;
                clients[slot].pending_request = false;
                clients[slot].buf_base_gen[0] = 0;
                clients[slot].buf_base_gen[1] = 0;
                clients[slot].last_sent_buf = -1;
                clients[slot].next_frame_us = 0;
            }
        }

        for (nfds_t idx = client_start; idx < nfds; idx++) {
            StreamClient *c = &clients[client_map[idx]];
            if (!c->active) {
                continue;
            }
            if (pfds[idx].revents & (POLLERR | POLLNVAL)) {
                ps_close_client(c);
                continue;
            }
            if (pfds[idx].revents & (POLLIN | POLLHUP)) {
                if (!ps_handle_client_input(c)) {
                    ps_close_client(c);
                    continue;
                }
            }
        }

        now_us = g_get_monotonic_time();
        bool any_due = false;
        for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
            if (clients[i].active && clients[i].pending_request && clients[i].next_frame_us <= now_us) {
                any_due = true;
                break;
            }
        }
        if (!any_due) {
            continue;
        }

        refresh_weather_if_needed(app, false);
        double elapsed = (double)(now_us - app->start_us) / 1e6;
        if (elapsed < 0.0) {
            elapsed = 0.0;
        }
        size_t frame_idx = (size_t)floor(elapsed * (double)app->cfg.fps) % app->frame_count;

        for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
            StreamClient *c = &clients[i];
            if (!c->active || !c->pending_request || c->next_frame_us > now_us) {
                continue;
            }
            StreamProfile *p = c->profile;
            if (!ps_ensure_profile_base(p, app, now_us) || !ps_render_logo_patch(p, app, frame_idx)) {
                ps_close_client(c);
                continue;
            }
            int next_buf = (c->last_sent_buf == 0) ? 1 : 0;
            if (c->buf_base_gen[next_buf] != p->base_gen) {
                memcpy(c->buf_maps[next_buf], p->base_rgba, p->frame_bytes);
                c->buf_base_gen[next_buf] = p->base_gen;
            }
            ps_swizzle_argb_to_rgba(p->logo_surf, c->buf_maps[next_buf], p->width, p->dirty_x, p->dirty_y);

            uint8_t fmsg[8];
            ps_write_le32(fmsg + 0, PS_MSG_FRAME);
            ps_write_le32(fmsg + 4, (uint32_t)next_buf);
            if (!ps_send_msg(c->fd, fmsg, sizeof(fmsg), -1)) {
                ps_close_client(c);
                continue;
            }
            c->pending_request = false;
            c->last_sent_buf = next_buf;
            c->next_frame_us = now_us + frame_interval_us;
        }
    }

    for (size_t i = 0; i < MAX_STREAM_CLIENTS; i++) {
        if (clients[i].active) {
            ps_close_client(&clients[i]);
        }
    }
    for (size_t i = 0; i < n_profiles; i++) {
        ps_free_profile(&profiles[i]);
    }
    return ok;
}

int main(int argc, char **argv) {
    AppState app;
    memset(&app, 0, sizeof(app));
    app.lock_fd = -1;

    bool showed_help = false;
    if (!parse_args(argc, argv, &app.cfg, &showed_help)) {
        free_stream_specs(&app.cfg);
        return 2;
    }
    if (showed_help) {
        free_stream_specs(&app.cfg);
        return 0;
    }

    if (app.cfg.stop_running) {
        bool ok = stop_running_instance();
        free_stream_specs(&app.cfg);
        return ok ? 0 : 1;
    }

    if (app.cfg.self_test) {
        bool ok = run_self_test(&app);
        free_frames(&app);
        free_stream_specs(&app.cfg);
        return ok ? 0 : 1;
    }

    if (app.cfg.render_preview) {
        bool ok = render_preview_png(&app);
        free_frames(&app);
        free_stream_specs(&app.cfg);
        return ok ? 0 : 1;
    }

    if (app.cfg.stream_socket_count > 0) {
        sigset_t mask, old_mask;
        sigemptyset(&mask);
        sigaddset(&mask, SIGTERM);
        sigaddset(&mask, SIGINT);
        sigaddset(&mask, SIGHUP);
        if (sigprocmask(SIG_BLOCK, &mask, &old_mask) != 0) {
            fprintf(stderr, "wayland-screensaver: sigprocmask() failed: %s\n", g_strerror(errno));
            free_stream_specs(&app.cfg);
            return 1;
        }
        int sig_fd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
        if (sig_fd < 0) {
            fprintf(stderr, "wayland-screensaver: signalfd() failed: %s\n", g_strerror(errno));
            sigprocmask(SIG_SETMASK, &old_mask, NULL);
            free_stream_specs(&app.cfg);
            return 1;
        }
        if (!load_frames(&app)) {
            close(sig_fd);
            sigprocmask(SIG_SETMASK, &old_mask, NULL);
            free_frames(&app);
            free_stream_specs(&app.cfg);
            return 1;
        }
        refresh_weather_if_needed(&app, true);
        bool ok = run_pixel_stream_server(&app, sig_fd);
        close(sig_fd);
        sigprocmask(SIG_SETMASK, &old_mask, NULL);
        free_frames(&app);
        free_stream_specs(&app.cfg);
        return ok ? 0 : 1;
    }

    bool already_running = false;
    app.lock_fd = acquire_instance_lock(&already_running);
    if (app.lock_fd < 0) {
        return already_running ? 0 : 1;
    }

    if (!load_frames(&app)) {
        free_frames(&app);
        close(app.lock_fd);
        return 1;
    }

    refresh_weather_if_needed(&app, true);

    gdk_set_allowed_backends("wayland");
    gtk_init(&argc, &argv);
    if (!gtk_layer_is_supported()) {
        fprintf(stderr, "wayland-screensaver: compositor does not support wlr-layer-shell\n");
        free_frames(&app);
        close(app.lock_fd);
        return 1;
    }

    app.start_us = g_get_monotonic_time();
    app.overlays = g_ptr_array_new_with_free_func(free_overlay);

    guint sig_term = g_unix_signal_add(SIGTERM, on_signal, &app);
    guint sig_int = g_unix_signal_add(SIGINT, on_signal, &app);
    guint sig_hup = g_unix_signal_add(SIGHUP, on_signal, &app);

    GdkDisplay *display = gdk_display_get_default();
    int n_monitors = gdk_display_get_n_monitors(display);
    for (int i = 0; i < n_monitors; i++) {
        GdkMonitor *mon = gdk_display_get_monitor(display, i);
        if (mon) {
            add_monitor_overlay(&app, mon);
        }
    }
    gulong added_id = g_signal_connect(display, "monitor-added", G_CALLBACK(on_monitor_added), &app);
    gulong removed_id = g_signal_connect(display, "monitor-removed", G_CALLBACK(on_monitor_removed), &app);

    gtk_main();

    g_source_remove(sig_term);
    g_source_remove(sig_int);
    g_source_remove(sig_hup);
    g_signal_handler_disconnect(display, added_id);
    g_signal_handler_disconnect(display, removed_id);

    g_ptr_array_free(app.overlays, TRUE);
    app.overlays = NULL;
    free_frames(&app);
    if (ftruncate(app.lock_fd, 0) != 0) {
    }
    close(app.lock_fd);
    return 0;
}
