# Rawayana Tickets

MCP human-in-the-loop para buscar y reservar entradas de Rawayana 2027 en Ticketmundo sin dejar a una persona mirando la fila virtual.

## Cómo funciona

1. El MCP abre una ventana visible de Chrome en la [página oficial de Rawayana 2027](https://rawayana2027.ticketmundo.com.ve/).
2. Si aparece Cloudflare, el agente se detiene y pide intervención humana.
3. La persona completa la verificación en esa misma ventana. El MCP no resuelve ni evade el desafío.
4. Playwright mantiene la misma sesión, perfil y cookies, y el agente continúa desde allí.
5. El agente vigila la cola y escucha el estado de reservas que alimenta el mapa. Busca por fecha, sección, fila y cantidad, con asientos contiguos opcionales.
6. Al llegar al checkout, el MCP se detiene y devuelve el control. Esa página y el pago quedan completamente en manos de la persona.

La información publicada para esta venta indica un plazo de **10 minutos** dentro del checkout. El monitor devuelve el tiempo restante desde que selecciona las ubicaciones.

## Herramientas

| Herramienta | Función |
| --- | --- |
| `browser_start` | Abre Chrome y conecta la sesión por CDP. |
| `browser_snapshot` | Lee texto y controles visibles con referencias seguras. |
| `browser_click` | Hace clic y se detiene antes de entrar al checkout. |
| `browser_fill` | Llena datos normales y bloquea campos sensibles. |
| `human_handoff` | Trae Chrome al frente para Cloudflare o datos sensibles. |
| `event_dates` / `event_date_change` | Lista funciones o cambia de fecha conservando la sesión. |
| `queue_watch_*` | Vigila la fila virtual en segundo plano. |
| `queue_session_diagnostics` | Detecta pases de cola duplicados entre pestañas sin exponerlos. |
| `browser_inspect` | Lee atributos y colores DOM/SVG de la disponibilidad. |
| `availability_watch_*` | Detecta cambios y selecciona la cantidad solicitada. |
| `seat_map_search` | Busca IDs de asiento por sección y fila. |
| `seat_availability_*` | Espera el estado real del mapa y selecciona por ID. |
| `network_log` | Observa URLs, métodos y estados sin cuerpos, cookies ni cabeceras. |
| `approval_*` | Gestiona la autorización humana de la acción final. |

## Requisitos

- Node.js 20 o posterior.
- Google Chrome o Microsoft Edge.
- Una aplicación compatible con MCP.

## Instalación

```bash
git clone https://github.com/voftec/rawa-tickets-mcp.git
cd rawa-tickets-mcp
npm install
npm run build
```

### Transporte stdio

Claude Desktop y Gemini CLI pueden lanzar el servidor como proceso local:

```json
{
  "mcpServers": {
    "rawa-tickets-mcp": {
      "command": "node",
      "args": ["/ruta/absoluta/rawa-tickets-mcp/dist/index.js"]
    }
  }
}
```

En Windows, usa una ruta como `C:\\Users\\TU_USUARIO\\rawa-tickets-mcp\\dist\\index.js`.

### Streamable HTTP local

Para clientes que usan MCP por HTTP:

```bash
npm run start:http
```

El endpoint queda en `http://127.0.0.1:3740/mcp`. Solo escucha en la máquina local. No se debe publicar directamente en Internet porque controla una sesión real del navegador.

## Flujo sugerido para el agente

> Abre Rawayana Tickets. Si aparece Cloudflare, pídeme que lo complete. Después busca dos entradas para la fecha y zona que te indique. Espera la cola y la disponibilidad sin saltarte controles. Selecciona las ubicaciones al aparecer y avísame cuando toque entrar al checkout.

El agente debe confirmar con la persona la fecha, sección, fila, cantidad, preferencia de asientos contiguos y precio máximo antes de activar `seat_availability_start` con `autoSelect: true`.

## Señales observadas

- Cada función anuncia si requiere cola y el nombre del recurso que debe autorizarse.
- Ticketmundo conserva el puesto activo en `sessionStorage`, valida que el recurso autorizado coincida y envía un heartbeat cada 30 segundos.
- Si una pestaña usa un puesto autorizado para otro recurso, el cliente abandona ese puesto y vuelve a la landing.
- La prueba con dos pestañas verificó que dos accesos ya concedidos pueden coexistir con pases y heartbeats independientes; no demostró qué causó un rebote anterior. Por eso cada monitor distingue cola, preselección, mapa y redirección.
- El mapa consulta su servidor de reservas cada 500 ms. La respuesta distingue asientos liberados, vendidos, bloqueados, reservados por terceros y reservados por la sesión.
- `seat_availability_start` lee ese estado ya cargado por la página. No añade sondeos al endpoint ni deduce disponibilidad por color.

## Configuración opcional

| Variable | Valor predeterminado |
| --- | --- |
| `RAWAYANA_CHROME_PATH` | Chrome o Edge detectado automáticamente |
| `RAWAYANA_CHROME_PROFILE` | `~/.rawa-tickets-mcp/chrome-profile` |
| `RAWAYANA_CDP_PORT` | `9222` |
| `RAWAYANA_APPROVAL_PORT` | `3737` |
| `RAWAYANA_MCP_PORT` | `3740` |

## Límites de seguridad

- No evade Cloudflare, CAPTCHAs, filas virtuales ni límites del vendedor.
- No rellena tarjetas, CVV, contraseñas, OTP ni códigos de verificación.
- No captura cuerpos de solicitudes, cookies ni cabeceras de autenticación.
- No entra al checkout ni interactúa con el pago.
- Usa un perfil de Chrome dedicado para no tocar el perfil personal.

## Licencia

MIT.
