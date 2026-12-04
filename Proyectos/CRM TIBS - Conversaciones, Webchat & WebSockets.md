---
title: CRM TIBS - Conversaciones, Webchat & WebSockets
type: technical-deep-dive
parent: "[[CRM TIBS API]]"
tags:
  - backend
  - websockets
  - socketio
  - webchat
  - conversations
  - omnicanalidad
date: 2026-09-08
status: produccion
---

# 💬 Conversaciones, Webchat & Arquitectura WebSockets

## 1. Visión General de la Capa en Tiempo Real
CRM TIBS API adopta un diseño distribuido para eventos en vivo mediante **Socket.IO** (`@nestjs/websockets`, `@nestjs/platform-socket.io`), estructurado en **5 gateways independientes** para evitar la congestión de eventos y asegurar baja latencia en la interfaz de usuario.

```mermaid
graph TD
    subgraph Frontend Client / Navegador
        WS_CLI[Socket.IO Client]
    end

    subgraph 5x Gateways Especializados NestJS
        G_CONV["/conversations Gateway<br/>Mensajería, Agente IA, Asignación"]
        G_NOTIF["/notifications Gateway<br/>Alertas in-app, Menciones"]
        G_ACT["/activities Gateway<br/>Citas, Tareas, Calendario"]
        G_PIPE["/pipelines Gateway<br/>Movimientos en Kanban de Oportunidades"]
        G_TICK["/tickets Gateway<br/>Incidencias, Cambios de Estado de Soporte"]
    end

    WS_CLI <-->|Namespace: conversations| G_CONV
    WS_CLI <-->|Namespace: notifications| G_NOTIF
    WS_CLI <-->|Namespace: activities| G_ACT
    WS_CLI <-->|Namespace: pipelines| G_PIPE
    WS_CLI <-->|Namespace: tickets| G_TICK
```

---

## 2. Los 5 Gateways de WebSockets

### 2.1. Gateway de Conversaciones (`src/conversations/conversations.gateway.ts`)
* **Namespace:** `/conversations`
* **Transportes:** `websocket`, `polling` (con fallback automático).
* **Eventos Emitidos:**
  * `message_received`: Nuevo mensaje entrante de prospecto o emitido por el agente de IA / operador humano.
  * `bot_status_changed`: Notifica si el agente de IA ha sido encendido o apagado para esa conversación específica.
  * `conversation_assigned`: Notifica la asignación de un operador humano al chat.
  * `tenant_consumption_updated`: Notifica la actualización en tiempo real de los tokens consumidos por el inquilino (disparado vía listener desacoplado `@OnEvent(CONVERSATION_EVENTS.TENANT_CONSUMPTION_UPDATED)`).

### 2.2. Gateway de Notificaciones (`src/notifications/notifications.gateway.ts`)
* **Namespace:** `/notifications`
* **Propósito:** Envío instantáneo de alertas de sistema, recordatorios próximos a vencer, asignación de nuevas oportunidades o menciones internas entre colaboradores.
* **Seguridad & Autenticación:** Valida el Bearer JWT en el handshake (`client.handshake.auth.token`). La unión a la sala privada `user_${userId}` requiere verificación exitosa de firma contra `JWT_SECRET`, previniendo suscripciones no autorizadas a notificaciones de terceros.

### 2.3. Gateway de Actividades (`src/activities/activities.gateway.ts`)
* **Namespace:** `/activities`
* **Propósito:** Sincronización en vivo del calendario interno del CRM cuando un compañero de equipo crea, edita o completa una reunión o llamada.

### 2.4. Gateway de Pipelines (`src/pipelines/pipelines.gateway.ts`)
* **Namespace:** `/pipelines`
* **Propósito:** Actualización colaborativa del tablero Kanban de oportunidades. Cuando un ejecutivo arrastra una tarjeta a otra etapa, el cambio se refleja instantáneamente en las pantallas de los demás ejecutivos sin recargar la página.

### 2.5. Gateway de Tickets (`src/tickets/tickets.gateway.ts`)
* **Namespace:** `/tickets`
* **Propósito:** Refresco en tiempo real de la cola de soporte, notificación de tickets escalados por incumplimiento de SLA y nuevos comentarios de clientes.

---

## 3. Módulo de Webchat Público (`src/webchat`)

### 3.1. Widget Incrustable & Aislamiento Multi-Tenant
El módulo de webchat permite a los clientes de CRM TIBS integrar un widget de chat en vivo en sus sitios web y landing pages corporativas mediante un fragmento de JavaScript ligero (`widget.js`), manteniendo el aislamiento estricto por esquemas (*Database-Per-Schema*):
* **Identificación del Tenant (`tenantKey`):** El widget de la landing page envía en cada solicitud el UUID público del canal (`channel_configs.id`) o token verificado, evitando exponer el nombre del esquema PostgreSQL (`tenant_<slug>`).
* **Resolución con Caché LRU:** `ConversationsService.findTenantSchemaByWidgetKey(tenantKey)` localiza el inquilino en memoria (TTL de 300s con `@nestjs/cache-manager`) iterando `public.tenants` activos si no está en caché, con fallback directo por `schema_name`.
* `GET /api/webchat/public/init`: Valida el `tenantKey` recibido como query parameter o header `x-tenant-key`, comprobando la vigencia del canal para inicializar el widget externo.
* `POST /api/webchat/public/message`: Ingesta el mensaje del visitante (`SendPublicWebchatMessageDto`) ejecutado dentro de `TenantContextService.run({ tenantSchema }, ...)`. Si el visitante envía `email` o `phone`, enriquece o vincula automáticamente el prospecto en la tabla `clients` del tenant. Aplica el rate limiter de webhooks (`200 req/min`) y emite en vivo a los asesores comerciales vía WebSocket (`ConversationsGateway`).
* `GET /api/webchat/public/messages/:visitorId?tenantKey=...`: Devuelve el historial de mensajes de la conversación, datos del contacto y estado del bot (`botActive`).
* **Soporte de Landing Pages Externas y CORS Dinámico:** El backend autoriza dinámicamente orígenes web cruzados en `src/main.ts` para que los sitios web externos de los clientes puedan consumir la API sin bloqueos de navegador.

### 3.2. Handoff Humano-IA (Alternancia de Control)
* Por defecto, las conversaciones entrantes son atendidas por el Agente de IA (`bot_active = true`) con un debounce de 7 segundos (`scheduleAiReplyDebounce`), procesando con el prompt, subagentes y RAG vectorial exclusivo del esquema del inquilino.
* Un operador humano puede tomar el control de la conversación en cualquier momento mediante `PATCH /api/conversations/:id/bot-status` o respondiendo directamente desde la bandeja omnicanal del CRM (`POST /api/conversations/:id/messages`).
* Al apagarse el bot, el sistema silencia las respuestas del LLM y permite que el ejecutivo responda manualmente (`sender = 'user'`). Al responder, el mensaje se marca como entregado (`delivered`) y se visualiza de inmediato en el widget externo del visitante.

## 4. Asistente de Webchat Interno & Ejecución de Acciones (`WebchatActionExecutorService`)
El Webchat Interno asiste a ejecutivos y administradores para consultar métricas y ejecutar acciones operativas en lenguaje natural:
* **Doble Método de Entrada (Texto y Audio con IBM Speech-to-Text) y Memoria de Sesión Completa:**
  * **Entrada por Texto (`POST /api/webchat/query`):** Recibe `question` (texto plano) y `conversationHistory` (`ConversationMessageDto[]`) manteniendo la memoria conversacional _stateless_ en el backend y gestionada por el estado del cliente. El backend procesa la totalidad del `conversationHistory` enviado por el frontend sin recortar mensajes, de modo que toda la sesión activa se mantiene en contexto hasta que el usuario limpie el chat en el frontend (`conversationHistory: []`).
  * **Entrada por Audio (`POST /api/webchat/transcribe`):** Recibe un archivo de audio grabado desde el navegador (`multipart/form-data`, campo `audio` o `file`) protegido por `AuthGuard('jwt')`. Utiliza `SpeechToTextService.transcribeAudio()` (con transcodificación automática a `WAV 16kHz mono` mediante `ffmpeg-static` para contenedores `webm`, `mp4`, `m4a` y `aac`) y devuelve `{ text, transcript }`. El frontend inyecta este texto transcrito como texto plano en su `conversationHistory` y ejecuta `POST /api/webchat/query`, garantizando compatibilidad total con el contexto del LLM y la reconstrucción multi-turno.
* **Flujos Multi-Turno:** Si una solicitud carece de parámetros indispensables (fecha, detalle, tipo de actividad o correo de contacto), el motor detiene la ejecución y solicita los datos pendientes conservando el contexto en turnos sucesivos.
* **Validación Obligatoria de Correo en Contactos:** Al programar actividades (`createActivity`) vinculadas a un contacto (`clientId`, `contacto` o `contactIds`), el sistema valida obligatoriamente que dicho contacto tenga un correo electrónico registrado en el CRM. Si carece de correo, el asistente solicita explícitamente el correo antes de agendar. Cuando el usuario proporciona el correo (en el mismo mensaje o en turnos sucesivos), el sistema actualiza y persiste el correo en el registro del contacto (`Client`) y completa la creación de la actividad automáticamente.
* **Modificación de Oportunidades y Cambio de Etapa (`modifyOpportunity`):** Permite actualizar montos, productos, catálogos, y mover oportunidades entre etapas del pipeline (`stage_id`) en lenguaje natural (ej. *"muevela a calificado"*, *"cambia a propuesta"*, *"pasa a negociación"*). Resuelve dinámicamente la etapa contra el catálogo real `tblstagescatalog` del pipeline mediante `resolveStage`, aplicando coincidencias semánticas e insensibles a mayúsculas/acentos, emitiendo la actualización en vivo por WebSocket (`PipelinesGateway`) y registrando la transición en `opportunity_trackings`.
* **Búsqueda Flexible y Resiliente de Oportunidades:** Búsqueda difusa y compacta que tolera diferencias de espacios (ej. *"redmagic"* coincide con *"Cotización Red Magic"*), palabras clave y búsqueda compuesta por nombre y apellido de clientes (`CONCAT(cliente.nombre, ' ', COALESCE(cliente.apellido, '')) ILIKE :hint`).
* **Fusión de Contexto Multi-Turno (`mergeHistoryContext`):** Si el usuario busca o consulta una oportunidad en un turno (ej. *"Cotización Red Magic"*) y en el turno siguiente simplemente ordena *"muevela a calificado"*, el sistema recupera la oportunidad de los mensajes previos (del usuario o de la respuesta del asistente) e inyecta la etapa de destino automáticamente.

* **Control de Acceso y Estado de Audio en WebChat Interno (`GET /api/webchat/audio-status` y `POST /api/webchat/transcribe`):**
  * `GET /api/webchat/audio-status` (JWT) informa `{ globalProvider, rawModelProvider, usesIbmStt, ibmAudioEnabled, audioEnabled, transcribeEndpointEnabled }` según el proveedor global y `public.tenants.ibm_audio_enabled`.
  * `POST /api/webchat/transcribe` rechaza con `403 ForbiddenException` cualquier intento de envío de audio cuando el proveedor global es `ibm` y el add-on del tenant está deshabilitado (`ibm_audio_enabled = false`); cuando está habilitado, transcribe con `transcribeWithMetrics()`, audita la duración en `public.audio_transcription_logs` (`channel: 'webchat_interno'`, `user_id`) sin descontar tokens del plan y devuelve `{ text, transcript, durationSeconds }`. Cuando el proveedor global es `gemini` o `azure_openai`, no invoca IBM Speech-to-Text y retorna `501 NotImplementedException`.

* **Cobertura Multi-Turno Completa en Todas las Acciones Mutables (`WebchatActionExecutorService.executeAction` + `mergeHistoryContext`):**
  * `executeAction()` propaga `conversationHistory` y `originalQuestion` a todos los handlers mutables, extendiendo el rescate multi-turno mediante `mergeHistoryContext()` y `WebchatQueryPlannerService.detectPendingActionFromHistory()` hacia `createOpportunity` (nombre de proyecto, empresa/cliente, monto, moneda `USD`/`MXN` y coincidencia natural contra opciones activas de catálogos dinámicos), `modifyActivity` (rescate tras `Conflicto de Horario` por índice o nueva hora sin sobrescribir el título con horarios sueltos), `createTicket` (preservación de `Título:` ante solicitud exclusiva de `Descripción del Problema`), `createClient` y `createCompany` (conservación de correo, teléfono, empresa, puesto, web, dirección y asignación de usuario/ejecutivo sin aceptar placeholders genéricos como `"nuevo cliente"` o `"nueva oportunidad"`).

## 5. Canales Externos (WhatsApp Cloud API, Meta, Instagram & Messenger)

### 5.1. Regla de Ventana de Atención (24h con Margen de Seguridad de 23 Horas)
Meta impone en WhatsApp Cloud API la *Customer Service Window* de 24 horas a partir del último mensaje entrante del cliente (`lastCustomerMessageAt`).
Para evitar fallos de entrega silenciosos y rechazos de Meta en tránsito (Error `#131047: Re-engagement message`), CRM TIBS API aplica una política preventiva con **margen de seguridad de 23 horas** (`WHATSAPP_WINDOW_HOURS_MARGIN = 23`):
* `isCustomerWindowActive(23)`: Evalúa si la conversación está dentro del margen seguro de 23 horas.
* **Bloqueo Preventivo:** Si la ventana expiró, el endpoint `POST /api/conversations/:id/messages` rechaza mensajes de texto libre con HTTP `400 Bad Request` (`code: 'WHATSAPP_24H_WINDOW_EXPIRED'`), evitando guardar mensajes no entregados en la base de datos.
* **Enriquecimiento de Listas:** `GET /api/conversations` devuelve para cada conversación `is24HourWindowActive`, `windowExpiresAt` y `safetyWindowExpiresAt`.

### 5.2. Plantillas Oficiales de Meta (WhatsApp Message Templates)
* `GET /api/conversations/:id/templates`: Retorna **únicamente la plantilla base configurada** (con su `id` oficial de Meta, `name` y componentes `BODY`), evitando sobrecargar al operador con plantillas ajenas al inicio de chat. Admite `?all=true` para consultar el catálogo completo de Meta si fuera necesario.
* `POST /api/conversations/:id/template-message`: Envía una plantilla pre-aprobada (`type: 'template'`) con sus componentes/variables a Meta Graph API. Registra el mensaje en la tabla `messages` con `messageType: 'template'`, `status: 'sent'`, el `wamid` devuelto por Meta, y almacena en `content` el **texto real e interpolado de la plantilla** (con sus variables sustituidas, encabezado y pie de página), garantizando que la burbuja del chat muestre el mensaje legible y exacto enviado al cliente.

### 5.3. Rastreo de Estados de Entrega (Webhooks `statuses`)
* La tabla `messages` incluye `status` (`'pending' | 'sent' | 'delivered' | 'read' | 'failed'`), `messageType`, `externalMessageId` (`wamid`) y `errorMessage`.
* `ConversationsService.handleIncomingWebhook`: Procesa las notificaciones de estado de Meta (`value.statuses`), actualiza el registro en la base de datos del tenant y emite en tiempo real a los navegadores mediante el WebSocket Gateway (`message_status_updated`).

### 5.4. Plantilla Base de Inicio y Sincronización Directa con Meta Graph API
Para iniciar conversaciones o reabrir el canal tras la expiración de la ventana de 23h, CRM TIBS implementa el concepto de **Plantilla Base** persistida en la tabla dedicada `whatsapp_templates`:
* **Tabla `whatsapp_templates`:** Guarda las plantillas vinculadas a cada configuración de canal (`channelConfigId`), con `templateId` (Meta ID), `name` (estrictamente inmutable: `crm_inicio_conversacion`), `category` (`'MARKETING'`), `language` (`'es'`), `bodyText` (por defecto `'Hola {{1}}, ¿cómo estás? Me comunico contigo para dar seguimiento y revisar lo siguiente:'`), `status` (`'APPROVED' | 'PENDING' | 'REJECTED'`) y la bandera `isBase = true`.
* **Soporte de Variables Estrictamente Delimitado (Máximo 3):**
  * `{{1}}`: Nombre del contacto o cliente (`client.nombre` o `conversation.clientName`).
  * `{{2}}`: Nombre de la empresa asociada al contacto en el CRM (`client.company.nombre` o `client.empresa`, ej. *"TIBS MX"*). Si el contacto no tiene empresa vinculada, se resuelve y envía **vacío** (con sanitización transparente para evitar errores de parámetro vacío en Meta Graph API).
  * `{{3}}`: Nombre del asesor, ejecutivo de cuenta o usuario logueado (`client.ejecutivo.username` o `user.username`).
  * La API valida que las variables sean estrictamente correlativas y no permite más de 3 variables.
* **Edición con Impacto Directo en Meta:**
  * `PUT /api/conversations/channels/:channelConfigId/base-template`:
    * **Restricción estricta de campos:** Solo permite modificar `headerText`, `bodyText` y `footerText`. El nombre técnico es obligatorio e inmutable (`crm_inicio_conversacion`) de acuerdo a las directivas de Meta.
    * Si la plantilla ya tiene `templateId`: envía `POST https://graph.facebook.com/v19.0/{templateId}` con los nuevos componentes (`BODY`, `HEADER`, `FOOTER`).
    * Si es nueva: envía `POST https://graph.facebook.com/v19.0/{wabaId}/message_templates` con nombre `crm_inicio_conversacion`, categoría `MARKETING`, idioma `es` y componentes con ejemplos dinámicos realistas (`Juan Pérez`, `TIBS MX`, `Carlos Asesor`). Guarda el ID oficial retornado por Meta.
  * `GET /api/conversations/channels/:channelConfigId/base-template`: Consulta la plantilla base del canal y sincroniza en vivo su estado (`status`), componentes y categoría (`MARKETING`) desde Meta Graph API.
  * `POST /api/conversations/channels/:channelConfigId/select-base-template`: Permite asignar una plantilla aprobada preexistente en Meta como la plantilla base del canal.
* **Uso en Conversación:**
  * `GET /api/conversations/:id/base-template`: Obtiene la plantilla base y resuelve dinámicamente las 3 variables con los datos reales del contacto (`resolvedVariables`: `1` -> contacto, `2` -> empresa del contacto o `""`, `3` -> ejecutivo/asesor).
  * `GET /api/conversations/:id/templates`: Retorna exclusivamente la plantilla base con su ID de Meta.
  * `POST /api/conversations/:id/template-message`: Si no se pasan componentes explícitos, autocompleta automáticamente las variables con el nombre del contacto, la empresa vinculada al contacto (`TIBS MX` o vacía si no existe) y el asesor asignado. Sanitiza parámetros vacíos para que Meta Graph API nunca falle con código 100.

##### 5.5. Enriquecimiento en Vivo de Metadatos de Canales (`GET /api/conversations/channels`)
Para asegurar la total alineación con Meta App Review y la visualización de activos en la UI:
- `findChannels()` consulta en vivo a Meta Graph API (`v19.0`) con timeout seguro (`AbortSignal.timeout(4000)`) y resiliencia ante errores:
  - **Instagram:** Consulta `fields=username,name,profile_picture_url` devolviendo `igUsername` y `metaProfileName` (ej. `@tibsbilly`).
  - **Facebook / Messenger:** Consulta `fields=name,id,picture` con fallback a `/me`, retornando `fbPageName`.
  - **WhatsApp:** Consulta `fields=verified_name,display_phone_number` retornando `waVerifiedName`.
- Retorna el objeto enriquecido con propiedades de primer nivel (`igUsername`, `fbPageName`, `waVerifiedName`, `metaProfileName`, `metaDetails`).

### 5.6. Facebook Login for Business & Meta OAuth2 (`MetaOauthService`)
Para eliminar la necesidad de configuración manual de credenciales (App ID, Page ID, token permanente y webhook verify token) por parte de los clientes:
* **Flujo OAuth2 Centralizado con Aislamiento Multi-Tenant:**
  * `GET /api/conversations/oauth/facebook/auth-url`: Genera la URL oficial de autorización de Meta (`https://www.facebook.com/v19.0/dialog/oauth`) codificando en el parámetro `state` el `tenantSchema`, `userId`, `channel` y `timestamp` en Base64.
  * **Scopes aislados por canal (con soporte completo para Meta Business Portfolio):**
    * **Facebook (`facebook`):** `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`, `pages_messaging`, `business_management`, `public_profile`.
    * **Instagram (`instagram`):** `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`, `business_management`, `instagram_basic`, `instagram_manage_messages`, `public_profile`.
* **Canje, Resolución Resiliente de Portafolio, Auto-Suscripción y Verificación Estándar:**
  * `GET /api/conversations/oauth/facebook/callback`:
    1. Decodifica el `state`, valida `tenantSchema` y `userId`, y extrae `targetChannel`.
    2. Canjea el código de autorización por un token de usuario y luego por un `Long-Lived User Access Token` (60 días).
    3. Resuelve páginas administradas con `access_token` en 3 niveles (solicitando `instagram_business_account` únicamente cuando `targetChannel === 'instagram'` y registrando errores detallados de Graph API vía `logGraphApiError`):
       * **Primario:** `GET /me/accounts` (con `business_management` para exponer páginas administradas en Meta Business Portfolio).
       * **Fallback 1:** `GET /debug_token` filtrando únicamente `target_ids` de permisos `pages_*` (excluyendo nodos `IGUser` / `business_management`) y consultando `GET /{pageId}` (respaldado por `pages_read_engagement`).
       * **Fallback 2:** `GET /me/businesses` (`owned_pages` y `client_pages`, respaldado por `business_management`). Si Meta autoriza la página pero no emite Page Access Token, retorna un mensaje explícito solicitando Control Total y 2FA en el Portafolio.
    4. Auto-suscribe automáticamente la página seleccionada a los Webhooks de Meta mediante `POST /{page-id}/subscribed_apps?subscribed_fields=messages,messaging_postbacks`.
    5. Usa la verificación por defecto `'meta_oauth_auto'` (`verifyMetaWebhook`) sin requerir variables en `.env`.
    6. Normaliza las consultas de credenciales de canal en TypeORM (`In(['facebook', 'messenger'])`) para asegurar que el canal `'messenger'` y `'facebook'` utilicen las mismas credenciales activas del tenant, resolviendo envíos de salida en tiempo real.
    7. Ejecuta la persistencia dentro de `TenantContextService.run({ tenantSchema }, ...)` para registrar o actualizar los registros en `channel_configs` (canal `facebook` y canal `instagram`), validando conflicto multi-tenant (`checkAssetConflictInOtherTenants`).
    8. Responde con `renderPopupResponse`: emite `window.opener.postMessage({ type: 'META_OAUTH_SUCCESS' })` y cierra la ventana emergente automáticamente.

### 5.7. Capa Semántica: Resolución de Rangos Temporales e Intervalos Dinámicos (`WebchatCubeExecutorService`)
Para garantizar que las consultas analíticas en lenguaje natural sobre intervalos temporales pasados o futuros no colapsen en un solo día:
* **Semanas Dinámicas (`hace N semanas`, `semana antepasada`, `en N semanas`):**
  * Se calcula el rango completo de lunes a domingo `[targetMonday, targetSunday]` en lugar de evaluar una fecha puntual `-(N * 7)`.
  * Sintoniza términos coloquiales como `"la semana antepasada"`, `"semana antepasada"` (equivalente a $N = 2$) y días relativos de semanas pasadas (`"el viernes de la semana antepasada"`).
* **Meses y Años Dinámicos (`hace N meses`, `mes antepasado`, `hace N años`):**
  * `hace N meses` y `el mes antepasado`: Generan el intervalo completo del mes calendario desde el primer día (`YYYY-MM-01`) hasta el último día del mes (`YYYY-MM-lastDay`).
  * `hace N años` y `el año antepasado`: Generan el intervalo anual completo (`YYYY-01-01` a `YYYY-12-31`).
  * **Años, Trimestres (Q) y Mes-Año Explícitos (`resolveDateRange`):** Soporta expresiones como `"2026"`, `"año 2026"`, `"Q1 2026"`, `"primer trimestre de 2026"`, `"noviembre 2026"` y `"2026-11"`.
* **Auto-Reparación de Granularidades Temporales y Manejo de Errores HTTP 400 (`normalizeTemporalMembers` + Self-Healing Retry):**
  * Si el LLM genera miembros con sufijos temporales inválidos (`Oportunidades.createdAtMonth`, `Oportunidades.createdAtQuarter`, `Actividades.fechaMonth`, etc.), `WebchatCubeExecutorService.normalizeTemporalMembers()` los convierte automáticamente a `timeDimensions` con su `granularity` válida (`year`, `quarter`, `month`, `week`, `day`) antes de consultar Cube.dev.
  * `executeCubeQuery` retorna errores HTTP estructurados (`CubeExecutionError`) en lugar de ocultarlos como `data: []`; ante un `400 UserError`, `WebchatService` ejecuta un reintento AI-First (`buildCubeRepairPrompt`) o devuelve un mensaje transparente al usuario.
* **Sincronización con el Router LLM (`WebchatPromptBuilderService`) y Síntesis Post-Cube (`WebchatService`):**
  * Los prompts documentan `timeDimensions[].granularity`, dimensiones calendario estacionales (`createdYear`, `createdQuarter`, `createdMonthNumber`, `createdYearMonth`) y `requiresPostCalculation` / `calculationSpec`.
  * Para proyecciones porcentuales (`+20%`), repartos proporcionales por `Q`/mes o cálculos sobre el historial (`290` oportunidades), `WebchatService.synthesizePostCubeCalculation()` ejecuta una síntesis AI-First post-Cube con respaldo matemático determinista (`computeDeterministicAnalyticalFallback`, método de resto mayor) evitando fórmulas literales `{Oportunidades.count * 1.2}`.
  * `WebchatSecurityService.isPersonalFirstPersonQuery()` reconoce verbos en pasado de 1ª persona singular (`di de alta`, `agregué`, `subí`, `generé`, etc.) para preservar `ejecutivoId` en consultas personales de Admins.
  * `WebchatResponseFormatterService.cleanTableDataForFrontend()` preserva y traduce buckets con granularidad (`.month` → `Mes`, `.quarter` → `Trimestre`, `.year` → `Año`) y `WebchatService` omite tablas huérfanas de una sola columna `COUNT`.

### 5.8. Interpolación Robusta de Plantillas de Respuesta (`WebchatResponseFormatterService`)
* **Soporte de Placeholders Vacíos y Posicionales:**
  * Detecta y sustituye llaves vacías `{}` generadas por modelos LLM (estilo Python format) con el valor de la medida principal (`Actividades.count`, etc.) o secuencialmente según la lista de columnas.
  * Soporta índices posicionales (`{0}`, `{1}`) y alias semánticos comunes (`{total}`, `{count}`, `{cantidad}`, `{resultado}`, `{valor}`, `{monto}`).
  * Limpia cualquier llave residual no resuelta (`/\Rule\{[a-zA-Z0-9_.]*\}/g`) para evitar que se muestren corchetes `{}` en la interfaz de usuario.

* **Protección de Moneda y Normalización de Tablas/Listas de Gastos (`isCurrencyField`, `cleanTableDataForFrontend`, `formatDateOnly`):**
  * [`isCurrencyField`](src/webchat/services/webchat-response-formatter.service.ts#L32) evalúa las heurísticas monetarias exclusivamente sobre `colName` (sin considerar el prefijo del cubo como `Gastos.`) y descarta campos anotados como `string`/`time`/`boolean` o columnas descriptivas (`concepto`, `receiptUrl`, `descripcion`, `nombre`, `username`, etc.), evitando que cadenas de texto se formateen como `$0.00 MXN`.
  * [`formatDateOnly`](src/webchat/services/webchat-response-formatter.service.ts#L152) transforma columnas `DATE` calendario (ej. `Gastos.fecha`) directamente a `DD/MM/YYYY` sin aplicar desplazamiento horario UTC (`-6h`).
  * [`cleanTableDataForFrontend`](src/webchat/services/webchat-response-formatter.service.ts#L166) omite `Gastos.montoSum` cuando la fila ya incluye `Gastos.monto`, y normaliza las claves visibles (`Gastos.concepto` -> `Concepto`, `Gastos.monto` -> `Monto`, `Gastos.fecha` -> `Fecha registro`), evitando además colisiones con heurísticas del frontend (`WebChat.tsx`).
  * [`formatDataRowsAsList`](src/webchat/services/webchat-response-formatter.service.ts#L334) y [`generateSmartSummary`](src/webchat/services/webchat-response-formatter.service.ts#L465) incorporan formato dedicado para `Gastos`, exclusión de doble conteo entre `Gastos.monto` y `Gastos.montoSum`, y etiquetas singular/plural (`gasto`/`gastos`).
* **Consolidación Multi-Fila en `simpleFormat` (`buildMultiRowTemplateContext`):**
  * Cuando una consulta analítica con detalle devuelve múltiples filas (`data.length > 1`) pero `responseTemplate` solo interpola placeholders de medidas agregadas o tokens genéricos (como `{Gastos.montoSum}`), [`buildMultiRowTemplateContext`](src/webchat/services/webchat-response-formatter.service.ts#L909) suma/agrega los valores numéricos de todas las filas en lugar de utilizar únicamente `data[0]`.

### 5.9. Ejecución de Acciones: Agendamiento de Actividades, Días Relativos y Recordatorios (`WebchatActionExecutorService`)
* **Resolución Temporal Inmune a Substring Matches (`parseNaturalDate`):**
  * `pasado mañana` se evalúa strictly antes que `mañana` para evitar que la coincidencia por subcadena colapse una cita a +1 día en vez de +2 días.
  * Aislamiento de horas frente a días de mes (`4 de octubre a las 3 pm` no confunde el día `4` con la hora).
  * Aislamiento de textos de recordatorio (`a las 3 pm con recordatorio a la 1 pm` preserva `3 pm` para la actividad y `1 pm` para el recordatorio).
  * Función `buildDateInTz(year, month, day, hour, minute)` inmune a desfases en límites de mes y cambios de horario en `America/Mexico_City`.
* **Recordatorios Personalizados y Tolerancia a Errores Tipográficos:**
  * Soporta horas específicas (`"con recordatorio a la 1 pm"`, `"a las 13:00"`), diferencias relativas (`"2 horas antes"`), `"misma hora"` y errores tipográficos comunes (`"reordatorio"`).
  * Asigna la fecha del recordatorio calculada en el mismo día de la actividad en la zona horaria del CRM.
* **Resolución Dinámica de Tipos de Actividad (`resolveTypeActivity`):**
  * Detecta el tipo tanto desde parámetros explícitos como desde el texto descriptivo de la acción (`Demostración`, `Reunión`, `Llamada`, `Visita`), validando contra el catálogo activo en el esquema del tenant (`tbltypeactivities`).

### 5.10. Resolución Resiliente de Perfiles de Facebook Messenger (Fallback por Fan Page)
* **Reto:** En versiones recientes de Meta Graph API, la consulta directa de nodos PSID (`GET /{PSID}?fields=first_name,last_name`) devuelve `error_code: 100, error_subcode: 33` si la App de Meta no ha completado el proceso de revisión pública o restringe perfiles.
* **Estrategia Resiliente en `ConversationsService`:** Si la consulta directa al PSID no entrega el nombre, el sistema ejecuta de forma automática e inmediata un fallback consultando los participantes de la conversación mediante el endpoint de la Fan Page:
  `GET /v19.0/{page_id}/conversations?user_id={senderId}&fields=participants`
* **Auto-actualización de Entidades:** Extrae el participante coincidente de la lista (`participant.name`), asigna el nombre real a `conversation.clientName` y actualiza automáticamente el registro `client.nombre` en la base de datos del tenant, garantizando que el contacto deje de mostrarse como *"Usuario de Facebook"*.


### 5.11. Soporte de Notas de Voz y Audios (IBM Watson Speech to Text & Respuesta IA)
* **Arquitectura de Transcripción (`SpeechToTextService`):**
  * Servicio desacoplado en `src/conversations/speech-to-text.service.ts` conectado a la instancia oficial de **IBM Watson Speech to Text** (`us-south`).
  * Autenticación HTTP Basic directa (`Authorization: Basic base64('apikey:' + apiKey)`), reduciendo sobrecarga de SDKs externos.
  * Modelo predeterminado: `es-MX_BroadbandModel` (Español de México, banda ancha) con fallback configurable por variable de entorno `IBM_SPEECH_TO_TEXT_MODEL`.
* **Descarga y Persistencia Física de Audios (`StorageService.saveBuffer`):**
  * **WhatsApp:** Procesa webhooks con `message.type === 'audio'`. Consulta metadata en Graph API `GET /v19.0/{audioId}` para obtener URL temporal de `lookaside.fbsbx.com` y descarga el búfer binario en formato `audio/ogg;codecs=opus`.
  * **Messenger & Instagram:** Detecta `messaging.message.attachments` con `type === 'audio'`. Descarga el búfer de audio directamente desde la URL del CDN de Meta (`audio/mp4`, `audio/aac`).
  * **Almacenamiento Físico Inmutable:** El archivo de audio se persiste automáticamente mediante `StorageService.saveBuffer` en `uploads/conversations/audios/${timestamp}_${mediaId}.${ext}` (compatible de forma nativa con Local Storage y Azure Blob Storage).
  * **Endpoint de Streaming:** `GET /api/conversations/media/:filename` permite reproducir o descargar audios con soporte de headers de rango HTTP para scrubbing y reproducción fluida en cualquier navegador.
* **Modelo Híbrido: Persistencia Omnicanal + Transcripción IA:**
  * El mensaje se persiste en la tabla `messages` con `messageType: 'audio'`, `mediaUrl` (URL del archivo), `mediaMimeType` y `content: transcriptText`.
  * **Atención Humana (Bot Apagado):** El asesor comercial cuenta con el archivo de audio reproducible directamente en el módulo de conversaciones, eliminando la dependencia ciega de la transcripción.
  * **Atención Automatizada (Bot Activo):** Se programa el debounce de 7 segundos (`scheduleAiReplyDebounce`). Si el usuario no envía más mensajes en esa ventana, `triggerAiReply` recupera el texto transcrito de `content` y lo entrega al motor agéntico (`AiAgentOrchestratorService`) para generar la respuesta contextual.
  * Se emite en vivo a los asesores mediante `ConversationsGateway` (`message_received`) con todos los metadatos multimedia.

* **Política por Proveedor Global y Add-on por Tenant (`SpeechToTextService.getAudioPolicy` & `processIncomingWebhookAudio`):**
  * **Proveedor global `ibm` (`watsonx` / `ibm`) con `ibm_audio_enabled = false`:** Los webhooks de WhatsApp, Messenger e Instagram omiten la descarga del binario, no invocan `SpeechToTextService` ni el agente LLM; registran el evento en `messages` (`messageType: 'audio_unsupported'`, `content: '[Nota de voz no procesada - Soporte de audio deshabilitado]'`) y responden automáticamente al usuario externo solicitando su consulta en texto (`sendAudioDisabledReply`).
  * **Proveedor global `ibm` con `ibm_audio_enabled = true`:** Descargan y persisten el audio, calculan su duración exacta en segundos (WAV RIFF o `ffmpeg-static` probe) mediante `transcribeWithMetrics()`, auditan el consumo en `public.audio_transcription_logs` (sin descontar tokens del plan), almacenan `mediaDuration` en `messages` y entregan el texto transcrito al LLM si el bot está activo y se detectó habla.
  * **Proveedor global multimodal (`gemini` / `openai` / `azure_openai`):** El add-on IBM no bloquea el canal ni invoca `SpeechToTextService`; los audios recibidos se descargan y persisten en almacenamiento sin pasar por IBM STT (en espera de la fase de envío de audio nativo en `callGemini` / `callOpenAI`).

* **Post-procesamiento y Normalización de Transcripciones (`src/common/utils/spoken-spanish.util.ts`):**
  * `SpeechToTextService.transcribeWithMetrics()` aplica `normalizeSpokenSpanishText()` sobre el texto devuelto por IBM Watson antes de entregarlo al WebChat o canales externos.
  * Corrige símbolos monetarios extranjeros alucinados por `smart_formatting=true` (`₽`, `₱`, `₹`, etc. → `$`) y convierte separadores hablados (`punto`, `guion`, `guion bajo`, `arroba`) tanto en correos como en usernames/identificadores y dominios dictados (p. ej. *"el nombre del usuario es marco punto tráfico"* → `marco.tráfico`) sin alterar prosa común (*"en punto"*, *"punto de venta"*).


### 4.1. Sincronización en Tiempo Real de Acciones en la UI (WebSockets Multi-Tenant)
Para garantizar que cualquier acción ejecutada desde el Webchat Interno (crear/modificar oportunidades, programar actividades o levantar tickets) se refleje instantáneamente en las pantallas activas del CRM (Tablero Kanban de Pipeline, Calendario de Actividades, Helpdesk) sin requerir recargar la página (F5):
* **Preservación Íntegra de la Entidad `User`:**
  * `WebchatController` recibe `@GetUser() user: User` y lo transfiere intacto a través de `WebchatService.processQuery` y `WebchatActionExecutorService.executeAction`.
  * Los métodos de creación y actualización (`opportunitiesService.create`, `opportunitiesService.update`, `activitiesService.create`, `activitiesService.update`, `ticketsService.create`, `ticketsService.update`) reciben la entidad de usuario completa en lugar de objetos podados `{ id: user.id } as User`.
  * Esto asegura que los historiales de interacciones, notificaciones internas y auditorías atribuyan la autoría al usuario y asesor real, en vez de registrar al usuario como `"Sistema"`.
* **Resolución Explícita del Esquema del Tenant (`resolvedTenant`):**
  * Para prevenir que llamadas en segundo plano o el contexto asíncrono (`AsyncLocalStorage`) se degraden o resuelvan el esquema base `'public'` (especialmente en sesiones de rol SuperAdmin o llamadas encadenadas con LLMs), los servicios de dominio computan el esquema objetivo de forma jerárquica:
    `const resolvedTenant = (user as any)?.tenant?.schema_name || (typeof (user as any)?.tenant === 'string' && (user as any)?.tenant !== 'public' ? (user as any).tenant : TenantContextService.getTenantSchema());`
  * Este `resolvedTenant` se envía como argumento explícito a las funciones emisoras de los gateways (`emitOpportunityCreated`, `emitOpportunityUpdated`, `emitOpportunityDeleted`, `emitActivityCreated`, `emitActivityUpdated`, `emitActivityDeleted`, `emitTicketCreated`, `emitTicketUpdated`, `emitTicketDeleted`).
* **Enrutamiento Estricto y Auditoría de Salas en Gateways:**
  * En `PipelinesGateway`, `ActivitiesGateway` y `TicketsGateway`, el método `getTargetRoom(tenantSchema)` prioriza el esquema explícito validado, vinculando la emisión a la sala aislada `tenant:${tenantSchema}`.
  * Previene activamente la fuga de datos (*Cross-Tenant Data Leakage*) bloqueando emisiones involuntarias a `tenant:public`.
  * Se integran trazas de registro estructuradas (`this.logger.log`) para auditar en tiempo real el envío de eventos hacia los clientes de Socket.IO conectados en el frontend.


### 4.2. Resolución Ortográfica, Desempate Semántico y Clarificación de Ambigüedad
Para evitar tanto fallos por errores ortográficos/tildes como falsos positivos destructivos al modificar datos en el CRM:
* **Resolución Insensible a Tildes y Caracteres Diacríticos:**
  * Las búsquedas en `WebchatActionExecutorService` utilizan la función inmutable de base de datos `public.f_unaccent_immutable(texto)`, respaldada por el índice B-tree `idx_opportunities_nombre_norm` creado en todos los esquemas (`public` y `tenant_*`).
  * Permite que consultas de texto plano (ej. `"cotizacion 4"`) coincidan determinísticamente con registros titulados con tildes (ej. `"Cotización 4"`).
* **Desempate Semántico con Damerau-Levenshtein y Ponderaciones:**
  * Se implementa `rankEntitiesByRelevance` en `webchat-entity-ranker.util.ts` para evaluar similitud de cadena completa, inclusión de subcadenas, palabras clave y tolerancia a erratas tipográficas.
* **Confirmación Interactiva ante Ambigüedad:**
  * Si se encuentran múltiples candidatos con puntajes cercanos ($\Delta < 1500$), el Webchat no adivina ni ejecuta la modificación a ciegas. En su lugar, responde solicitando confirmación al usuario y listando las opciones encontradas con sus metadatos clave (nombre, cliente/empresa, monto y etapa).


### 5.12. WhatsApp Embedded Signup (Conexión Simplificada On-Behalf-Of)
Para homologar la experiencia de usuario con la conexión simple de Facebook e Instagram, se implementa la integración nativa con **Meta WhatsApp Embedded Signup**:
* **Endpoints de Soporte en `ConversationsController` y `MetaOauthService`:**
  * `GET /api/conversations/oauth/meta-config`: Expone dinámicamente al frontend el `appId` y el `whatsappConfigId` (`META_WHATSAPP_CONFIG_ID`) registrados en Meta for Developers, evitando duplicación y desincronización de credenciales.
  * `POST /api/conversations/oauth/whatsapp/embedded-callback`: Ingesta el payload de `ConnectWhatsAppEmbeddedDto` (`code`, `wabaId`, `phoneNumberId` y `name`).
* **Flujo Automatizado de Alta:**
  1. Canjea en vivo el código temporal de autorización por un token de acceso mediante `POST https://graph.facebook.com/v19.0/oauth/access_token`.
  2. Auto-suscribe automáticamente la WABA a los Webhooks de la App mediante `POST https://graph.facebook.com/v19.0/{wabaId}/subscribed_apps` con autorización Bearer.
  3. Consulta metadata en Graph API `GET /{phoneNumberId}?fields=verified_name,display_phone_number` para nombrar amigablemente la cuenta en el CRM.
  4. Valida unicidad multi-tenant mediante `checkAssetConflictInOtherTenants('whatsapp', phoneNumberId, tenantSchema)` para impedir colisiones entre empresas.
  5. Persiste el canal en `channel_configs` del tenant con `verifyToken = 'meta_oauth_auto'` e `isActive = true`.
  6. Garantiza la existencia e inicialización de la plantilla base `crm_inicio_conversacion` (`isBase = true`), asegurando que el envío outbound y la ventana de 23 horas queden listos de inmediato para operar.

* **Estrategia de Tokens para Proveedor de Plataforma (Tech Provider Multi-Tenant):**
  * Al vincular la cuenta mediante Embedded Signup, el backend canjea en vivo el código de autorización por un **Business Integration System User Access Token** exclusivo para esa WABA y número de teléfono.
  * **Aislamiento Multi-Tenant de Permisos:** Este token generado dinámicamente es permanente para la integración empresarial del cliente y cuenta con permisos delegados explícitos (`whatsapp_business_messaging`, `whatsapp_business_management`) sobre los activos del tenant. El backend persiste dicho token directamente en `channel_configs.accessToken` del esquema del tenant, sin sobrescribirlo con tokens centrales de la plataforma, garantizando que Meta Graph API autorice sin restricciones las consultas de metadatos, envío de plantillas y mensajes en cada inquilino de forma independiente.


---

## 9. Blindaje de Seguridad en Entrada Omnicanal y Webchat (`Anti-SQLi` & `Tool Isolation`)

* **Validación en `POST /conversations/test-receive`:** Protegido con `@UseGuards(AuthGuard('jwt'))` para impedir inyección no autenticada de mensajes y creación arbitraria de conversaciones/contactos.
* **Autorización de Salas en `ConversationsGateway`:** Los eventos `@SubscribeMessage('set_tenant')` y `@SubscribeMessage('join_tenant')` validan que el socket autenticado tenga rol `superadmin` o que su `tokenTenant` coincida con el `tenantSchema` solicitado.
* **Protección de Datos Preexistentes en `receiveIncomingMessage` (`webchat`):** Al recibir metadatos `contactInfo` desde el widget público, solo se completan campos vacíos o nombres placeholder (`Visitante`) sin sobrescribir datos de clientes previamente verificados.
* **Guardrails Anti-SQLi y Restricción Estricta a Tools:** Tanto `AiAgentOrchestratorService` como `WebchatService` bloquean payloads SQL/DDL/DML en la entrada y garantizan que todo impacto en base de datos ocurra exclusivamente dentro del catálogo de herramientas autorizadas y validadas con Zod/RBAC.


### 4.3. Herramientas de Creación y Actualización de Clientes y Empresas en Webchat Interno (`createClient`, `modifyClient`, `createCompany`, `modifyCompany`)
* **Alcance Exclusivo en Webchat Interno (`POST /api/webchat/query`):**
  * Se integran las acciones `createClient`, `modifyClient`, `createCompany` y `modifyCompany` dentro de `WebchatActionExecutorService`, `WebchatPromptBuilderService` y `WebchatQueryPlannerService` bajo la política estricta de **Create, Read y Update** (sin eliminación de registros).
* **Guardado con Datos Parciales (`createClient` y `createCompany`):**
  * Aunque el asistente informa qué datos conforman el perfil completo (Cliente: `nombre`, `apellido`, `correo`, `telefono`, `puesto`, `empresa`, `category`; Empresa: `nombre`, `correo`, `telefono`, `website`, `direccion`), el registro se guarda inmediatamente en la base de datos siempre que se proporcione al menos el **Nombre**.
  * Al confirmar el alta, el asistente notifica amablemente qué campos opcionales quedaron en blanco para que el usuario pueda completarlos en un turno posterior si así lo desea.
* **Control de Acceso Basado en Roles (RBAC Comercial):**
  * **Ejecutivos (`executive` / `ejecutivo`):** Al crear clientes o empresas, se asigna automáticamente `ejecutivo_id = user.id`. En actualizaciones (`modifyClient`, `modifyCompany`), los ejecutivos únicamente pueden modificar registros donde `ejecutivo_id === user.id`; de lo contrario, el motor bloquea la operación con mensaje explícito de *Acceso Denegado*.
  * **Administradores y Superadministradores (`admin` / `superadmin`):** Pueden crear, reasignar y actualizar cualquier cliente o empresa del tenant.
* **Validación de Unicidad y Continuidad Multi-Turno:**
  * Verifica colisiones de correo electrónico (`correo` único en `clients`) y teléfono antes de insertar o actualizar, evitando errores de restricción SQL.
  * `mergeHistoryContext` recupera automáticamente el cliente o empresa recién creado/listado en el turno previo cuando el usuario envía datos complementarios en el siguiente mensaje.

### 4.4. Herramientas de Creación y Modificación de Gastos en Webchat Interno (`createExpense`, `modifyExpense`)
* **Política Estricta Create / Update (Lecturas en Capa Semántica Cube.dev):**
  * El Webchat Interno (`POST /api/webchat/query`) incorpora únicamente las acciones mutables `createExpense` y `modifyExpense` dentro de `WebchatActionType`, `WebchatPromptBuilderService`, `WebchatQueryPlannerService` y `WebchatActionExecutorService`, delegando mediante `ExpensesModule` (`exports: [ExpensesService]`) y el repositorio `Expense` inyectados en `WebchatModule`.
  * Las consultas analíticas o de lectura sobre gastos continúan atendiéndose exclusivamente por la capa semántica (`Cube.dev` en dominio `GASTOS`), sin agregar tool de lectura ni permitir eliminación de registros (`WebchatService` y `WebchatActionExecutorService` bloquean operaciones destructivas y acciones no autorizadas como `consultExpense`).
* **Validación Estricta XOR (`client_id` XOR `opportunity_id`) y Continuidad Multi-Turno:**
  * Todo gasto debe vincularse exactamente a **un Cliente (`client_id`)** o a **una Oportunidad (`opportunity_id`)**, nunca a ambos ni a ninguno, en concordancia con `ExpensesService.create()` y `ExpensesService.update()`.
  * Si el usuario envía ambos vínculos simultáneamente, el ejecutor rechaza la operación explicando la regla XOR. Si omite el vínculo o envía el nombre de una **Empresa**, solicita clarificación en el siguiente turno (sugiriendo hasta 5 contactos vinculados vía `clients.companyId` con filtro `ejecutivo_id` para ejecutivos) y recupera `concepto`, `monto` y `fecha` mediante `mergeHistoryContext`.
  * Al reasignar un gasto existente (`modifyExpense`) entre Cliente y Oportunidad, nulifica explícitamente la columna contraria (`null`) antes de llamar a `expensesService.update()`.
* **Control de Acceso Basado en Roles (RBAC):**
  * **Ejecutivos (`executive` / `ejecutivo`):** Registran gastos bajo su propio `user.id` y únicamente pueden modificar gastos donde `expense.usuario_id === user.id`; de lo contrario, el sistema responde con *Acceso Denegado*.
  * **Administradores y Superadministradores (`admin` / `superadmin`):** Pueden asignar `createExpense` a otro usuario mediante `ejecutivo` y modificar gastos de cualquier colaborador.
* **Desambiguación, Voz en Español y Fechas Relativas:**
  * Búsqueda tolerante a acentos (`public.f_unaccent_immutable`) y ranking semántico (`rankEntitiesByRelevance`) con desambiguación numerada y selección multi-turno por índice (`"el 1"`, `"el 2"`).
  * Soporte de montos hablados en español (`parseSpokenSpanishNumber`, ej. *"quinientos pesos"* → `500`), extracción heurística priorizada en `WebchatQueryPlannerService` (`gasto`/`viático`/`reembolso` evaluado antes de `oportunidad`) y fechas relativas calculadas en la zona horaria del tenant (`America/Mexico_City`: `hoy`, `ayer`, `anteayer`, `hace N días`, días de la semana y `DD de mes`).

* **Normalización de Voz, Distinción `usuario` vs `cliente` y Rescate Multi-Turno (`spoken-spanish.util.ts`):**
  * `WebchatQueryPlannerService` y `WebchatActionExecutorService` comparten las utilidades de `src/common/utils/spoken-spanish.util.ts` (`extractExpenseAmountFromText`, `extractExpenseConceptFromText`, `extractExpenseUserFromText`, `isInvalidOrGenericExpenseConcept`) para soportar montos provenientes de STT con símbolos extraños (`₽600` → `600`), bloquear conceptos genéricos o corruptos (*"nuevo gasto"*, restos de *"del usuario..."* o *"con un monto de..."*) y extraer `usuario`/`ejecutivo` sin confundirlo con `cliente`.
  * `WebchatActionExecutorService.resolveUser()` normaliza tildes Unicode NFD y separadores (`marco.tráfico` / `marco punto tráfico` / `marcó` → `marco.trafico`). Si un Administrador especifica un usuario inexistente, solicita verificar el username preservando `Concepto` y `Monto`; además, `detectPendingActionFromHistory` y `mergeHistoryContext` mantienen activo `createExpense` ante respuestas tras *"No encontré ningún cliente/usuario..."* conservando `Responsable:`, `Monto:` y `Concepto:`.


### 4.5. Herramientas de Creación/Modificación de Productos y Actualización de Tickets en Webchat Interno (`createProduct`, `modifyProduct`, `modifyTicket`)
* **Política Estricta Create / Update sin Impacto en Capa Semántica ni Multicanal:**
  * Se integran las acciones `createProduct`, `modifyProduct` y `modifyTicket` exclusivamente en el pipeline del Webchat Interno (`WebchatActionType`, `WebchatPromptBuilderService`, `WebchatQueryPlannerService` y `WebchatActionExecutorService`), manteniendo intactos los schemas de `Cube.dev` y el flujo omnicanal de `src/conversations/`.
  * Se importa `ProductsModule` en `WebchatModule` para delegar en `ProductsService.create()` y `ProductsService.update()`, sincronizando automáticamente cada alta o edición de producto con el almacén vectorial RAG (`ragService.ingestProduct` / `ragService.deleteProduct`).
* **Gestión de Catálogo de Productos (`createProduct` y `modifyProduct`):**
  * **Alta con Datos Parciales (`createProduct`):** Requiere únicamente el `nombre` del producto (validando duplicados con `ILike`) y acepta opcionalmente `precioBase` (con soporte de números hablados y moneda), `unidadMedida` (por defecto `'Pieza'`), `descripcion`, `observaciones` y `status`. Informa al usuario los campos opcionales pendientes para completarlos en turnos subsecuentes si lo desea.
  * **Actualización y Desambiguación de Variantes/Calibres (`modifyProduct`):** `resolveProductResolution` combina `rankEntitiesByRelevance` con validación estricta de calibres/medidas (`6-0`, `10-0`, etc.), presentando opciones numeradas en caso de ambigüedad y soportando continuidad multi-turno (`mergeHistoryContext`).
* **Modificación de Tickets de Mesa de Ayuda (`modifyTicket`):**
  * **Búsqueda por Folio o Asunto (`resolveTicketResolution`):** Localiza tickets de forma directa por número de folio (`#12`, `folio 12`) o mediante ranking semántico por título (`strtitle`) y cliente.
  * **Validación Conversacional de Notas de Resolución en Etapa `"Resuelto"`:** En apego a las reglas de negocio de `TicketsService.update()`, si el usuario solicita mover un ticket a la etapa `"Resuelto"` (o `stage_type === 1`) y el ticket carece de `notas_resolucion`, el asistente detiene la transición y solicita las notas de cierre en lenguaje natural; al recibirlas en el siguiente turno, completa automáticamente el cambio de etapa y las notas.
  * **Control de Acceso Basado en Roles (RBAC) y Tiempo Real:** Los usuarios con rol `executive` / `ejecutivo` solo pueden modificar tickets asignados a su propio `user.id` (`ticket.responsable_id === user.id`), mientras que `admin` / `superadmin` pueden actualizar y reasignar cualquier ticket. La actualización registra la trazabilidad en `ticket_interactions`, envía notificaciones internas y emite `emitTicketUpdated` vía `TicketsGateway`.

### 4.6. Filtrado Dinámico por Etapa del Pipeline, Protección de Consultas Globales de Admin y Montos en Cero (`WebchatSecurityService` & `WebchatResponseFormatterService`)
* **Protección contra Degradación a `VAGUE_SEARCH` en Consultas de Dominio (`WebchatQueryPlannerService` & `WebchatService`):**
  * `WebchatPromptBuilderService.buildRouterPrompt()` delimita explícitamente `VAGUE_SEARCH` únicamente a nombres propios aislados (*"Acme"*, *"Juan Pérez"*) sin módulos CRM, clasificando frases cortas nominales (*"oportunidades en prospecto"*, *"tickets abiertos"*) como `ANALYTICAL`.
  * `WebchatQueryPlannerService.isExplicitDomainOrAnalyticalQuery()` detecta de forma determinista módulos, etapas y métricas CRM: si el Router o Sub-Agente degrada la consulta a `VAGUE_SEARCH` (o alucina `canonicalSearchTerm` como *"oportunidades en prospección"*), `parseRouterClassification()`, `parsePlanFromLlm()` y `buildDomainFallbackPlan()` la reclasifican automáticamente a su dominio (`OPORTUNIDADES`, `TICKETS`, etc.) e `intent = 'ANALYTICAL'`, preservando `VAGUE_SEARCH` únicamente para búsquedas de nombres propios aislados.
* **Protección contra Autoinyección de `ejecutivoId` en Consultas Globales (`admin` / `superadmin`):**
  * `WebchatSecurityService.isPersonalFirstPersonQuery(question, username)` verifica si la consulta del usuario está formulada explícitamente en primera persona singular (*"mis"*, *"tengo"*, *"he vendido"*, *"yo"*, *"a mí"*) o menciona su propio `username`.
  * Cuando un `admin` o `superadmin` realiza una consulta global (ej. *"monto de oportunidades en etapa de prospecto"*) y el modelo LLM inyecta por error el propio `userId` en campos de seguridad (`Oportunidades.ejecutivoId`, `Actividades.userId`, etc.), `sanitizeFilters` descarta ese filtro personal alucinado para consultar toda la organización, manteniendo intacto el aislamiento estricto para el rol `executive`.
* **Resolución y Rescate Dinámico de Etapas Reales del Pipeline (`Etapas.nombre` vs `Etapas.stageType`):**
  * `WebchatActionExecutorService.getActiveOpportunityStages()` carga las etapas activas reales de `tblstagescatalog` (`blnstatus = true`) del tenant actual y las inyecta tanto en `WebchatPromptBuilderService.buildDomainPrompt('OPORTUNIDADES')` como en `WebchatSecurityService.sanitizeFilters()`.
  * Si el usuario consulta una etapa específica del pipeline por nombre (*"Prospecto"*, *"Calificado"*, *"Estimación"*, *"Propuesta"*, *"Negociación"*) y el LLM colapsó el filtro al genérico `Etapas.stageType = "0"`, `rescueExplicitOpportunityStageFilter()` lo reemplaza determinísticamente por `Etapas.nombre = "<EtapaReal>"`. Si el LLM envía términos genéricos en `Etapas.nombre` (*"abiertas"*, *"ganadas"*, *"perdidas"*), los redirige a `Etapas.stageType` (`"0"`, `"1"`, `"2"`).
* **Formateo de Montos en `$0.00` (*"Por definir"*), Paginación Completa sin Tope de 100 Registros y Eliminación de Duplicidad Lista + Tabla:**
  * **Sin tope artificial de 100 filas:** `WebchatSecurityService.sanitizeQueryLimit()` remueve cualquier `limit` arbitrario inyectado por el LLM cuando el usuario no solicitó un tope explícito (*"top N"*, *"primeros N"*, *"siguiente"*, *"última"*), mientras que `WebchatCubeExecutorService.executeCubeQuery()` solicita `UNBOUNDED_CUBE_LIMIT = 10000` y pagina automáticamente por `offset` (con deduplicación por llave primaria) si `Cube.dev` trunca páginas intermedias de 100 registros.
  * **Resumen Ejecutivo + Tabla Única (sin lista numerada repetida):** Cuando la respuesta entrega múltiples filas tabulares (`shouldRenderTable = !isComparativeStageSummary && cleanTableData.length > 1`), `WebchatResponseFormatterService.buildExecutiveDatasetSummary()` genera un resumen ejecutivo limpio (conteo total real, monto consolidado en MXN, desglose de oportunidades con monto cotizado vs `$0.00` *por definir* y distribución por etapa/tipo) sin repetir `1..N` en texto encima de la tabla interactiva. En consultas de 1 solo registro, comparativas de `stageType` o búsquedas vagas (`handleVagueSearch`), se envía `data: []` para evitar tablas redundantes.
  * `WebchatEntityMatcherService.fallbackFuzzyEntitySearch()` alinea las columnas PostgreSQL reales en `opportunities` (`nombre_proyecto`, `monto_total`, `ejecutivo_id`, `stage_id` + `LEFT JOIN tblstagescatalog`) y `tickets` (`ticket_number`, `strtitle`, `tipo_incidencia`, `responsable_id` + `LEFT JOIN ticket_stages`), limpiando palabras vacías de consulta.

---

### 4.7. Granularidades Temporales, Síntesis Analítica Post-Cube y Auto-Reparación (`WebchatService`, `WebchatCubeExecutorService`, `WebchatResponseFormatterService`)

* **Flujo Híbrido AI-First + Enrutamiento y Rescate Heurístico para Series Temporales y Proyecciones:**
  * **Prompts y Planificación (`WebchatPromptBuilderService`, `WebchatQueryPlannerService`, `webchat.interfaces.ts`):** El Sub-Agente conoce la propiedad `granularity` (`year`, `quarter`, `month`, `week`, `day`) dentro de `timeDimensions` y evita alucinar dimensiones inexistentes (`createdAtMonth`) o fórmulas en `responseTemplate` (`{Oportunidades.count * 1.2}`). Cuando la pregunta exige cálculos derivados (proyecciones `+20%`, reparto por `Q` o por mes sobre una meta como `290`), el plan marca `requiresPostCalculation: true` y `calculationSpec`. `parseRouterClassification()` (`hasExplicitDomainOrMathKeyword`, `inferDomainFromQuestion` con herencia del `conversationHistory`) y `buildDomainFallbackPlan()` rescatan seguimientos temporales clasificados erróneamente como `CONVERSATIONAL` o `VAGUE_SEARCH`, evitando filtrar datos históricos por años futuros (`2027`).
  * **Normalización Temporal y Auto-Reparación Cube (`WebchatCubeExecutorService`):** `normalizeTemporalMembers()` traduce defensivamente alias alucinados (`createdAtMonth`, `createdAtQuarter`, `Actividades.fechaMonth`, etc.) a `timeDimensions` válidas con `granularity`; `resolveDateRange()` soporta años explícitos (`"2026"`, `"año 2026"`), trimestres (`"Q1 2026"`, `"primer trimestre de 2026"`) y meses (`"noviembre 2026"`, `"2026-11"`). Además, `executeCubeQuery()` propaga `CubeExecutionError` (`status`, `message`, `isSchemaError`) en lugar de enmascarar errores HTTP `400` como 0 resultados, permitiendo un reintento AI-First (`buildCubeRepairPrompt`) o notificación clara en `WebchatService`.
  * **Síntesis Analítica Post-Cube (`WebchatService.synthesizePostCubeCalculation`):** Para consultas con `requiresPostCalculation` (o detectadas por `shouldUsePostCalculation`), tras obtener los datos reales de Cube.dev se ejecuta una síntesis cuantitativa **AI-First** (`buildPostAnalysisSynthesisPrompt`, auditada en `turnAccumulator` con `step: 'synthesis'`) con respaldo matemático determinista (`computeDeterministicAnalyticalFallback`, método de resto mayor para repartos enteros por trimestre o mes).
  * **Primera Persona y Formateo Tabular (`WebchatSecurityService` & `WebchatResponseFormatterService`):** `isPersonalFirstPersonQuery()` reconoce verbos de alta en primera persona singular (`di de alta`, `agregué`, `subí`, `cargué`, `generé`, `levanté`, etc.) preservando `ejecutivoId` para administradores sin afectar consultas plurales/globales (`tuvimos en general`). `formatTimeBucketEntry()`, `cleanTableDataForFrontend()`, `formatDataRowsAsList()` e `interpolateTemplateRow()` preservan y formatean cubetas con granularidad (`Noviembre 2026`, `Q4 2026`), evalúan/limpian expresiones residuales `{...}` y `WebchatService` evita renderizar tablas huérfanas con una sola columna `COUNT`.
## 10. Validación de Canales, Webhooks, WebChat y Auditoría DTO vs TypeORM (Bloque 3)
* **Canales Omnicanal y Plantillas Meta (`ConversationsController` / `conversations.dto.ts`):**
  * `SaveChannelConfigDto` valida `POST /api/conversations/channels` alineado a `ChannelConfig` (`channel` en `ALLOWED_CHANNEL_TYPES`, `name <= 255`, `accessToken <= 2048`, `appId`/`accountId`/`phoneNumberId`/`verifyToken <= 255`).
  * `TestReceiveMessageDto` tipa `POST /api/conversations/test-receive` (`text <= 4096`, `channel` permitido) y tanto canales, sub-agentes, plantillas base, Meta OAuth (`auth-url`, `embedded-callback`) como `test-receive` exigen `Admin` o `SuperAdmin`.
  * `AssignUserDto` valida `assignedUserId` como UUID v4 (con normalización `'' -> null`); `SendManualMessageDto` (`<= 4096`), `UpsertBaseTemplateDto` (`bodyText <= 1024`, `headerText`/`footerText <= 60`), `SelectExistingBaseTemplateDto`, `ConnectWhatsAppEmbeddedDto`, `GetMetaAuthUrlQueryDto` y `GetTemplatesQueryDto` acotan todas las entradas.
  * Los endpoints de webhook (`/webhook/:channel`) validan `:channel` dentro de `ALLOWED_CHANNEL_TYPES`, y tanto `MetaOauthService.handleCallback` como las búsquedas cross-tenant validan `TenantContextService.validateSchemaName` e `isUUID(userId)` antes de ejecutar SQL dinámico por esquema.
* **WebChat Interno y Público (`WebchatQueryDto`, `SendPublicWebchatMessageDto`, `GetPublicWebchatQueryDto`):**
  * `POST /api/webchat/query` acota `question` (`<= 4000`) y `conversationHistory` (`@ArrayMaxSize(100)`, `role` en `['user', 'assistant', 'system']`, `content <= 20000`).
  * `SendPublicWebchatMessageDto` limita `visitorId` (`<= 150`), `text` (`<= 4000`), `nickname` (`<= 120`), `email` (`<= 255`) y `phone` (`<= 50`). `GetPublicWebchatQueryDto` quedó conectado en `GET /webchat/public/init` y `GET /webchat/public/messages/:visitorId` (validando también longitud de `visitorId`).
