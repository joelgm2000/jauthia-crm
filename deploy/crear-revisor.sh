#!/usr/bin/env bash
# Crea (o renueva) un usuario de prueba para los revisores de Meta (por defecto en JAUTHIA Demo).
# Para EvoSport:  REVISOR_TENANT=evosport-store-m5ws REVISOR_EMAIL=revisor.evosport@jauthia.com bash deploy/crear-revisor.sh
# Uso:  cd ~/jauthia-crm && bash deploy/crear-revisor.sh
# La contraseña se genera aquí al azar y solo se muestra en esta pantalla: cópiala a
# Meta > Revisión de la app > Instrucciones para revisores. No queda guardada en ningún archivo.
set -euo pipefail
cd "$(dirname "$0")/.."

TENANT="${REVISOR_TENANT:-jauthia-demo-s8ju}"      # JAUTHIA Demo
EMAIL="${REVISOR_EMAIL:-revisor.meta@jauthia.com}"
NAME="Meta App Reviewer"

PASS="Jau-$(openssl rand -hex 8)"   # 20 caracteres (mínimo del CRM: 10)
HASH=$(printf '%s' "$PASS" | sudo docker compose exec -T app node -e \
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(require('bcryptjs').hashSync(s,12)))")
[[ "$HASH" == \$2* ]] || { echo "No se pudo cifrar la contraseña. No se cambió nada."; exit 1; }

ID="u_rev$(openssl rand -hex 6)"
NOW=$(($(date +%s) * 1000))
OUT=$(sudo docker compose exec -T db psql -U crm -d jauthia_crm -v ON_ERROR_STOP=1 -tA \
  -v id="$ID" -v t="$TENANT" -v e="$EMAIL" -v n="$NAME" -v h="$HASH" -v now="$NOW" <<'SQL'
SELECT CASE WHEN EXISTS (SELECT 1 FROM tenants WHERE id = :'t') THEN 'ok' ELSE 'sin-cliente' END;
INSERT INTO users (id, tenant_id, email, name, password_hash, role, created_at)
SELECT :'id', :'t', lower(:'e'), :'n', :'h', 'admin', :'now'::bigint
WHERE EXISTS (SELECT 1 FROM tenants WHERE id = :'t')
ON CONFLICT (email) DO UPDATE
  SET password_hash = EXCLUDED.password_hash, active = TRUE, token_version = users.token_version + 1
  WHERE users.tenant_id = EXCLUDED.tenant_id;
SQL
)
echo "$OUT" | grep -q '^ok' || { echo "No existe el cliente $TENANT. No se cambió nada."; exit 1; }

echo
echo "Listo. Usuario de prueba para Meta (cliente $TENANT, rol administrador):"
echo "  URL:         https://$(grep '^DOMAIN=' .env | cut -d= -f2)"
echo "  Correo:      $EMAIL"
echo "  Contraseña:  $PASS"
echo
echo "Cópialos a Meta > Revisión de la app > Instrucciones para revisores. No los compartas en chats."
unset PASS HASH
