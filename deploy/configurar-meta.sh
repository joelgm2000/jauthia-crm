#!/usr/bin/env bash
# Activa "Conectar con Meta" (Embedded Signup) y el webhook único de WhatsApp en el servidor.
# Uso:  cd ~/jauthia-crm && bash deploy/configurar-meta.sh
# Pide la clave secreta de la app sin mostrarla, crea el token de verificación y reinicia el CRM.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "No encuentro .env en $(pwd)"; exit 1; }

APP_ID="${META_APP_ID_IN:-1811881523412373}"        # App JAUTHIA CRM
CONFIG_ID="${META_ES_CONFIG_ID_IN:-3123482657994716}" # Configuración de registro insertado de WhatsApp

read -rsp "Pega la clave secreta de la app JAUTHIA CRM (no se verá) y presiona Enter: " SECRET; echo
[[ "$SECRET" =~ ^[a-f0-9]{32}$ ]] || { echo "Esa clave no tiene el formato de Meta (32 letras y números). No se cambió nada."; exit 1; }
# Meta confirma que la clave es de esta app (la clave no se muestra).
CHECK=$(curl -s "https://graph.facebook.com/v23.0/$APP_ID?fields=name&access_token=$APP_ID|$SECRET")
echo "$CHECK" | grep -q '"name"' || { echo "Meta dice que esa clave NO es de la app $APP_ID. Revisa que copiaste la de JAUTHIA CRM. No se cambió nada."; exit 1; }
echo "Clave correcta: $(echo "$CHECK" | sed -E 's/.*"name":"([^"]*)".*/\1/')"

VERIFY=$(grep '^META_WEBHOOK_VERIFY_TOKEN=' .env | cut -d= -f2- || true)
[ -n "$VERIFY" ] || VERIFY=$(openssl rand -hex 20)

set_var() { # set_var NOMBRE VALOR  (reemplaza la línea o la agrega)
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"
set_var META_APP_ID "$APP_ID"
set_var META_APP_SECRET "$SECRET"
set_var META_ES_CONFIG_ID "$CONFIG_ID"
set_var META_WEBHOOK_VERIFY_TOKEN "$VERIFY"
chmod 600 .env .env.bak.* 2>/dev/null || true
unset SECRET

sudo docker compose up -d
echo
echo "Listo. Ahora en Meta (app JAUTHIA CRM > WhatsApp > Configuración > Webhooks):"
echo "  URL de devolución de llamada:  https://$(grep '^DOMAIN=' .env | cut -d= -f2)/webhooks/whatsapp"
echo "  Token de verificación:         $VERIFY"
echo "Copia ese token, pégalo allá y toca 'Verificar y guardar'. No lo compartas en chats."
