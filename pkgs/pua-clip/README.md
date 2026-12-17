# Private backup photo search

Ask Pua to “find photos of a beach in 2018” or “find more pictures like this one”. Use `!status` for indexing progress. The archive search tool accepts `visual` for a short English description or `similar_to` for a file ID. An optional four-digit `year` filters dates from the archive. An indexed date on any copy takes precedence. Otherwise an exact year directory such as `2018/` supplies a labelled folder match. A folder year cannot establish a capture date. Ambiguous paths and undated photos without a year directory are excluded from year-specific results. Visual matches are suggestions and cannot establish a person's identity.

Pua uses the personal backup catalog and its existing read-only file grant. It checks the SHA-256 of each original. JPEG, PNG, GIF, HEIC, WebP, TIFF and BMP originals up to 18 MiB and 40 megapixels are eligible. The image decoder also limits allocations. The separate CLIP process reads inputs over pipes and loads pinned quantized ViT-B/32 weights from the Nix store. No upload, external inference, OCR or photo server is involved.

The encrypted archive database stores one 512-byte vector per distinct hash. Catalog refreshes reuse matching vectors and remove withdrawn hashes. Changing the encoder requires changing `MODEL` in `photos.rs` to invalidate old vectors.

`pua-photos.timer` starts after boot and schedules another batch 45 seconds after the previous one ends. Each batch handles up to 512 candidates at idle I/O priority with a 65% CPU quota. Interrupted work resumes from saved vectors. Failed items retry with increasing delays.

Check aggregate progress with `journalctl -u pua-photos.service -g indexed_photos`. In the configured Pua service environment, `pua check-photos` tests text search and image similarity without printing paths, sending messages or retrieving new files.
