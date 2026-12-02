#!/usr/bin/env bash
# Usage: bash scripts/new-person.sh <name> [timezone]
# Creates deployments/<name>/ and adds agent-<name> to docker-compose.override.yml.
# Works with macOS bash 3.2 and BSD tools (no sed -i, no ${var,,}, no associative arrays).
set -eu

name="${1:-}"
tz="${2:-Asia/Kolkata}"

if [ -z "$name" ]; then
  echo "Usage: bash scripts/new-person.sh <name> [timezone]   e.g. owner Asia/Kolkata" >&2
  exit 1
fi
case "$name" in
  *[!a-z0-9-]*|-*) echo "Invalid name '$name': use only lowercase letters, digits and dashes." >&2; exit 1 ;;
esac
case "$tz" in
  *[!A-Za-z0-9_/+-]*) echo "Invalid timezone '$tz' (example: Asia/Kolkata)." >&2; exit 1 ;;
esac

root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/deployments/$name"
override="$root/docker-compose.override.yml"
template="$root/deployments/_template"

if [ -e "$dir" ]; then
  echo "deployments/$name already exists. Nothing changed." >&2
  exit 1
fi
if [ -f "$override" ] && grep -q "^  agent-$name:" "$override"; then
  echo "docker-compose.override.yml already has agent-$name. Nothing changed." >&2
  exit 1
fi

mkdir -p "$dir"
# profile.yaml from the template, with the timezone line replaced (no sed -i).
if [ -f "$template/profile.yaml" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      timezone:*) printf 'timezone: %s\n' "$tz" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < "$template/profile.yaml" > "$dir/profile.yaml"
fi
# persona.md from the template: write it before the first start (see README).
if [ -f "$template/persona.md" ]; then
  cp "$template/persona.md" "$dir/persona.md"
fi
cat > "$dir/.env" <<ENVEOF
TZ=$tz
# Models (defaults are used if these stay commented). On an 8 GB Mac use the 3B model for both:
# LLM_MODEL_LARGE=qwen2.5:3b-instruct-q4_K_M
# LLM_MODEL_SMALL=qwen2.5:3b-instruct-q4_K_M
# LLM_MODEL_UNDERSTAND=qwen2.5:3b-instruct-q4_K_M
# EMBED_MODEL=nomic-embed-text
# Daily "all good" message (HH:mm, or off):
# HEARTBEAT_TIME=08:00
ENVEOF

# The container runs as uid 1000 (user "node"). On Linux the folder must be writable by it.
# macOS (Docker Desktop) handles this by itself.
chown_note=""
if [ "$(uname -s)" = "Linux" ]; then
  if [ "$(id -u)" = "0" ]; then
    chown -R 1000:1000 "$dir"
  else
    chown_note="  0. Linux only: let the container write to the folder (run once):
       sudo chown -R 1000:1000 deployments/$name
"
  fi
fi

if [ ! -f "$override" ]; then
  printf 'services:\n' > "$override"
fi
cat >> "$override" <<YMLEOF
  agent-$name:
    build:
      context: .
      dockerfile: docker/Dockerfile
    env_file: deployments/$name/.env
    volumes:
      - ./deployments/$name:/data
    networks:
      - agents
      - default
    restart: on-failure:5
YMLEOF

cat <<MSG
Created deployments/$name/ and added agent-$name to docker-compose.override.yml.

Next steps:
${chown_note}  Optional: describe the person in deployments/$name/persona.md before the first start.
  1. Start it (Mac: add -f docker-compose.mac.yml after the first -f):
       docker compose -f docker-compose.yml -f docker-compose.override.yml up -d --build agent-$name
  2. Show the QR code, then scan it in WhatsApp > Settings > Linked devices:
       docker compose -f docker-compose.yml -f docker-compose.override.yml logs -f agent-$name
MSG
