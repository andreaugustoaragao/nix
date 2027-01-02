#!/usr/bin/env python3
"""Reconcile Nix-managed OMP settings, MCP servers, and models into writable config files."""

import argparse
import copy
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import yaml

MCP_SCHEMA_URL = (
    "https://raw.githubusercontent.com/can1357/oh-my-pi/main/"
    "packages/coding-agent/src/config/mcp-schema.json"
)
RETIRED_PROVIDERS = ("llama-cpp-muse",)
SENTINEL = object()


def flatten_leaves(node, prefix=()):
    """Flatten nested dicts into {(key_tuple): leaf_value}."""
    if isinstance(node, dict) and node:
        leaves = {}
        for key, value in node.items():
            leaves.update(flatten_leaves(value, prefix + (str(key),)))
        return leaves
    if prefix:
        return {prefix: node}
    return {}


def get_path(doc, path):
    cur = doc
    for key in path:
        if not isinstance(cur, dict) or key not in cur:
            return SENTINEL
        cur = cur[key]
    return cur


def set_path(doc, path, value):
    cur = doc
    for key in path[:-1]:
        nxt = cur.get(key)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[key] = nxt
        cur = nxt
    cur[path[-1]] = copy.deepcopy(value)


def del_path(doc, path):
    if not path or not isinstance(doc, dict):
        return
    key = path[0]
    if key not in doc:
        return
    if len(path) == 1:
        doc.pop(key, None)
        return
    child = doc[key]
    if isinstance(child, dict):
        del_path(child, path[1:])
        if not child:
            doc.pop(key, None)


def encode_path(path):
    return json.dumps(list(path), separators=(",", ":"))


def decode_path(encoded):
    return tuple(json.loads(encoded))


def reconcile_config(desired_config, existing_config, prev_receipt_entries):
    """Three-way merge Nix-desired config into writable config.yml mapping."""
    result = copy.deepcopy(existing_config) if isinstance(existing_config, dict) else {}
    desired_leaves = flatten_leaves(desired_config)
    prev_leaves = {
        decode_path(k): v for k, v in (prev_receipt_entries or {}).items()
    }

    for path, desired_val in desired_leaves.items():
        current_val = get_path(result, path)
        prev_val = prev_leaves.get(path, SENTINEL)
        if current_val is SENTINEL or prev_val is SENTINEL or desired_val != prev_val:
            set_path(result, path, desired_val)

    for path, prev_val in prev_leaves.items():
        if path not in desired_leaves:
            current_val = get_path(result, path)
            if current_val is not SENTINEL and current_val == prev_val:
                del_path(result, path)

    next_receipt = {
        encode_path(path): copy.deepcopy(val) for path, val in desired_leaves.items()
    }
    return result, next_receipt


def reconcile_mcp(desired_servers, existing_mcp, prev_mcp_receipt):
    """Three-way merge Nix-managed MCP servers into writable mcp.json."""
    result = copy.deepcopy(existing_mcp) if isinstance(existing_mcp, dict) else {}
    if "$schema" not in result:
        result["$schema"] = MCP_SCHEMA_URL
    servers = result.get("mcpServers")
    if not isinstance(servers, dict):
        servers = {}
        result["mcpServers"] = servers

    prev_servers = prev_mcp_receipt or {}

    for name, desired_entry in desired_servers.items():
        prev_entry = prev_servers.get(name, SENTINEL)
        cur_entry = servers.get(name, SENTINEL)
        if cur_entry is SENTINEL or prev_entry is SENTINEL or desired_entry != prev_entry:
            entry = copy.deepcopy(desired_entry)
            if (
                isinstance(cur_entry, dict)
                and "enabled" in cur_entry
                and "enabled" not in entry
            ):
                entry["enabled"] = cur_entry["enabled"]
            servers[name] = entry

    for name, prev_entry in prev_servers.items():
        if name not in desired_servers and name in servers:
            cur_entry = servers[name]
            if isinstance(cur_entry, dict):
                comparable = {
                    k: v
                    for k, v in cur_entry.items()
                    if not (k == "enabled" and "enabled" not in prev_entry)
                }
                if comparable == prev_entry:
                    servers.pop(name, None)

    next_receipt = copy.deepcopy(desired_servers)
    return result, next_receipt


def translate_compat_for_omp(compat):
    """Translate Pi-only compat keys into OMP-supported compat keys."""
    out = copy.deepcopy(compat)
    mode = out.pop("promptCacheKeyMode", SENTINEL)
    if "supportsPromptCacheKey" not in out:
        if mode == "enabled":
            out["supportsPromptCacheKey"] = True
        elif mode == "disabled":
            out["supportsPromptCacheKey"] = False
    out.pop("sendSessionAffinityHeaders", None)
    if isinstance(out.get("whenThinking"), dict):
        out["whenThinking"] = translate_compat_for_omp(out["whenThinking"])
    return out


def translate_provider_for_omp(provider):
    """Return a copy of a Pi provider entry with OMP-compatible compat keys."""
    out = copy.deepcopy(provider)
    if isinstance(out.get("compat"), dict):
        out["compat"] = translate_compat_for_omp(out["compat"])
    models = out.get("models")
    if isinstance(models, list):
        out["models"] = [
            {**m, "compat": translate_compat_for_omp(m["compat"])}
            if isinstance(m, dict) and isinstance(m.get("compat"), dict)
            else m
            for m in models
        ]
    overrides = out.get("modelOverrides")
    if isinstance(overrides, dict):
        out["modelOverrides"] = {
            k: (
                {**v, "compat": translate_compat_for_omp(v["compat"])}
                if isinstance(v, dict) and isinstance(v.get("compat"), dict)
                else v
            )
            for k, v in overrides.items()
        }
    return out


def reconcile_models(
    pi_models, existing_omp_models, prev_providers_receipt, extra_providers=None, forbid_providers=()
):
    """Three-way merge Pi-managed and OMP-only providers into writable OMP models.yml."""
    forbidden = {name for name in forbid_providers if name}
    raw_providers = (
        dict(pi_models["providers"])
        if isinstance(pi_models, dict) and isinstance(pi_models.get("providers"), dict)
        else {}
    )
    if isinstance(extra_providers, dict):
        raw_providers.update(
            {k: v for k, v in extra_providers.items() if isinstance(v, dict)}
        )
    desired_providers = {
        name: translate_provider_for_omp(spec)
        for name, spec in raw_providers.items()
        if isinstance(spec, dict) and name not in forbidden
    }

    result = copy.deepcopy(existing_omp_models) if isinstance(existing_omp_models, dict) else {}
    providers = result.get("providers")
    if not isinstance(providers, dict):
        providers = {}
        result["providers"] = providers

    prev_providers = prev_providers_receipt or {}

    for name, desired_entry in desired_providers.items():
        prev_entry = prev_providers.get(name, SENTINEL)
        cur_entry = providers.get(name, SENTINEL)
        if cur_entry is SENTINEL or prev_entry is SENTINEL or desired_entry != prev_entry:
            providers[name] = copy.deepcopy(desired_entry)

    for name in RETIRED_PROVIDERS:
        if name not in desired_providers:
            providers.pop(name, None)

    for name in forbidden:
        providers.pop(name, None)

    for name, prev_entry in prev_providers.items():
        if name not in desired_providers and name in providers:
            if providers[name] == prev_entry:
                providers.pop(name, None)

    next_receipt = copy.deepcopy(desired_providers)
    return result, next_receipt


def is_symlink_to(path, target):
    if not path.is_symlink():
        return False
    try:
        return path.resolve(strict=False) == target.resolve(strict=False)
    except OSError:
        return False


def purge_models_db(models_db_file, forbid_providers):
    """Remove cached rows for forbidden providers from OMP's SQLite models.db."""
    forbidden = [name.strip().lower() for name in forbid_providers if name and name.strip()]
    if not forbidden or not models_db_file.exists():
        return
    tokens = list(forbidden)
    if "litellm" in forbidden and "webai" not in tokens:
        tokens.append("webai")
    conn = sqlite3.connect(models_db_file, timeout=5.0)
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        deleted = 0
        for table in (
            "model_cache",
            "model_cache_freshness",
            "thinking_capability",
            "endpoint_type_detection",
        ):
            if table not in tables:
                continue
            for tok in tokens:
                cur = conn.execute(
                    f"DELETE FROM {table} WHERE lower(provider_id) = ? OR lower(provider_id) LIKE ?",
                    (tok, f"{tok}:%"),
                )
                deleted += cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0
        if "composed_catalog" in tables:
            should_clear = deleted > 0
            if not should_clear:
                for inputs_val, payload_val in conn.execute(
                    "SELECT inputs, payload FROM composed_catalog"
                ):
                    hay = (inputs_val or "").lower()
                    blob = (
                        payload_val.decode("utf-8", errors="ignore").lower()
                        if isinstance(payload_val, (bytes, bytearray))
                        else str(payload_val or "").lower()
                    )
                    if any(tok in hay or tok in blob for tok in tokens):
                        should_clear = True
                        break
            if should_clear:
                conn.execute("DELETE FROM composed_catalog")
        conn.commit()
    finally:
        conn.close()


def purge_models_yaml(models_file, forbid_providers):
    """Strip forbidden providers from an existing models.yaml/models.yml file and sibling models.db."""
    forbidden = {name for name in forbid_providers if name}
    if not forbidden:
        return
    if models_file.exists() and not models_file.is_symlink():
        existing = load_yaml_mapping(models_file)
        providers = existing.get("providers")
        if isinstance(providers, dict):
            changed = False
            for name in list(providers):
                if name in forbidden:
                    providers.pop(name, None)
                    changed = True
            if changed:
                if providers == {} and set(existing) <= {"providers"}:
                    models_file.unlink(missing_ok=True)
                else:
                    rendered_yaml = yaml.safe_dump(
                        existing, sort_keys=False, default_flow_style=False, allow_unicode=True
                    )
                    atomic_write_text(models_file, rendered_yaml)
    purge_models_db(models_file.parent / "models.db", forbidden)


def sync_models(
    pi_models_file, omp_models_file, receipt_file, extra_providers_file=None, forbid_providers=()
):
    legacy_symlink = is_symlink_to(omp_models_file, pi_models_file)
    receipt = load_json_mapping(receipt_file)
    prev_providers = receipt.get("providers", {}) if isinstance(receipt.get("providers"), dict) else {}
    extra_providers = (
        load_json_mapping(extra_providers_file)
        if extra_providers_file is not None
        else {}
    )
    forbidden = {name for name in forbid_providers if name}

    if not pi_models_file.exists():
        if legacy_symlink:
            omp_models_file.unlink(missing_ok=True)
        if not extra_providers and not prev_providers and not forbidden:
            return
        pi_models = {}
    else:
        pi_models = load_json_mapping(pi_models_file)

    existing_omp_models = {} if legacy_symlink else load_yaml_mapping(omp_models_file)
    next_models, next_providers_receipt = reconcile_models(
        pi_models, existing_omp_models, prev_providers, extra_providers, forbidden
    )
    next_receipt = {
        "version": 1,
        "providers": next_providers_receipt,
    }

    if next_models.get("providers") == {} and set(next_models) <= {"providers"}:
        omp_models_file.unlink(missing_ok=True)
    elif legacy_symlink or omp_models_file.is_symlink() or next_models != existing_omp_models or not omp_models_file.exists():
        rendered_yaml = yaml.safe_dump(
            next_models, sort_keys=False, default_flow_style=False, allow_unicode=True
        )
        atomic_write_text(omp_models_file, rendered_yaml)

    if receipt_file.is_symlink() or next_receipt != receipt or not receipt_file.exists():
        atomic_write_text(receipt_file, json.dumps(next_receipt, indent=2) + "\n")

    if forbidden:
        purge_models_db(omp_models_file.parent / "models.db", forbidden)


def load_yaml_mapping(path):
    if not path.exists():
        return {}
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return {}
    loaded = yaml.safe_load(raw)
    if loaded is None:
        return {}
    if not isinstance(loaded, dict):
        raise ValueError(f"{path} must contain a YAML mapping")
    return loaded


def load_json_mapping(path):
    if not path.exists():
        return {}
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return {}
    loaded = json.loads(raw)
    if not isinstance(loaded, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return loaded


def atomic_write_text(path, text, mode=0o600):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.tmp.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--desired-config", type=Path)
    parser.add_argument("--desired-mcp", type=Path)
    parser.add_argument("--config-file", type=Path)
    parser.add_argument("--mcp-file", type=Path)
    parser.add_argument("--receipt-file", type=Path)
    parser.add_argument("--pi-models-file", type=Path)
    parser.add_argument("--omp-models-file", type=Path)
    parser.add_argument("--models-receipt-file", type=Path)
    parser.add_argument("--extra-providers-file", type=Path)
    parser.add_argument("--purge-models-file", type=Path)
    parser.add_argument("--forbid-provider", action="append", default=[])
    args = parser.parse_args()

    config_args = (
        args.desired_config,
        args.desired_mcp,
        args.config_file,
        args.mcp_file,
        args.receipt_file,
    )
    models_args = (
        args.pi_models_file,
        args.omp_models_file,
        args.models_receipt_file,
    )
    has_config = any(a is not None for a in config_args)
    has_models = any(a is not None for a in models_args)
    has_purge = args.purge_models_file is not None

    if not has_config and not has_models and not has_purge:
        parser.error("supply config/mcp, models sync, or --purge-models-file arguments")
    if has_config and not all(a is not None for a in config_args):
        parser.error(
            "--desired-config, --desired-mcp, --config-file, --mcp-file, and --receipt-file must be provided together"
        )
    if has_models and not all(a is not None for a in models_args):
        parser.error(
            "--pi-models-file, --omp-models-file, and --models-receipt-file must be provided together"
        )

    if has_config:
        desired_config = load_json_mapping(args.desired_config)
        desired_mcp = load_json_mapping(args.desired_mcp)

        existing_config = load_yaml_mapping(args.config_file)
        existing_mcp = load_json_mapping(args.mcp_file)
        receipt = load_json_mapping(args.receipt_file)

        next_config, next_config_receipt = reconcile_config(
            desired_config, existing_config, receipt.get("config", {})
        )
        next_mcp, next_mcp_receipt = reconcile_mcp(
            desired_mcp, existing_mcp, receipt.get("mcpServers", {})
        )
        next_receipt = {
            "version": 1,
            "config": next_config_receipt,
            "mcpServers": next_mcp_receipt,
        }

        if args.config_file.is_symlink() or next_config != existing_config or not args.config_file.exists():
            rendered_yaml = yaml.safe_dump(
                next_config, sort_keys=False, default_flow_style=False, allow_unicode=True
            )
            atomic_write_text(args.config_file, rendered_yaml)

        if args.mcp_file.is_symlink() or next_mcp != existing_mcp or not args.mcp_file.exists():
            rendered_mcp = json.dumps(next_mcp, indent=2) + "\n"
            atomic_write_text(args.mcp_file, rendered_mcp)

        if args.receipt_file.is_symlink() or next_receipt != receipt or not args.receipt_file.exists():
            atomic_write_text(args.receipt_file, json.dumps(next_receipt, indent=2) + "\n")

    if has_models:
        sync_models(
            args.pi_models_file,
            args.omp_models_file,
            args.models_receipt_file,
            args.extra_providers_file,
            args.forbid_provider,
        )

    if has_purge:
        purge_models_yaml(args.purge_models_file, args.forbid_provider)

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"omp-configure: {exc}", file=sys.stderr)
        sys.exit(1)
