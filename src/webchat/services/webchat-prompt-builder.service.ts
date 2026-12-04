import { Injectable } from '@nestjs/common';
import { WebchatDomain } from '../interfaces/webchat.interfaces';

@Injectable()
export class WebchatPromptBuilderService {
  /**
   * Construye el prompt ligero para el Agente Orquestador / Router (~350-450 tokens, < 4000 caracteres).
   * Su función es clasificar la intención (análisis, búsqueda, conversacional o ejecución de acción),
   * determinar el dominio temático de la consulta y estructurar parámetros de acción si aplica.
   */
  buildRouterPrompt(userId: string, userRole: string, username: string): string {
    const { roleDescription, fechaHoy, todayISO, horaActual, timezone } = this.getUserContext(userId, userRole, username);

    return `Eres el Agente Orquestador y Clasificador del CRM. Clasifica intención/dominio o estructura la acción.
[USUARIO] ${username} | ${roleDescription} | ${fechaHoy} (${todayISO}) ${horaActual} (${timezone})
[DOMINIOS] 1."OPORTUNIDADES" 2."TICKETS" 3."CLIENTES_EMPRESAS" 4."ACTIVIDADES" 5."GASTOS" 6."PRODUCTOS" 7."VAGUE_SEARCH" 8."CONVERSATIONAL" 9."ACTION_EXECUTION" 10."MULTI_DOMAIN"
[REGLAS]
1. Responde SIEMPRE un único JSON válido.
2. "CONVERSATIONAL": intent/domain "CONVERSATIONAL" y "responseTemplate".
3. "VAGUE_SEARCH": SOLO nombres propios aislados ("Acme", "Juan Pérez") SIN módulos/etapas CRM ("oportunidades", "tickets", "clientes", "empresas", "actividades", "gastos", "productos", "etapa", "ventas", "pipeline"). Si menciona módulo o etapa (ej. "oportunidades en prospecto"), usa "ANALYTICAL".
4. "ACTION_EXECUTION": "actionPlan":{"action":"createOpportunity"|"modifyOpportunity"|"createActivity"|"modifyActivity"|"createTicket"|"modifyTicket"|"createClient"|"modifyClient"|"createCompany"|"modifyCompany"|"createExpense"|"modifyExpense"|"createProduct"|"modifyProduct","parameters":{...}}
   * Client: targetClient,nombre,apellido,correo,telefono,puesto,empresa,categoria,estatus,ejecutivo.
   * Company: targetCompany,nombre,nuevoNombre,correo,telefono,website,direccion,estatus,ejecutivo.
   * Activity: activity,tipoActividad("Llamada"|"Reunión"|"Demostración"),fecha(YYYY-MM-DD),hora(HH:mm),targetTime/Date,newTime/Date,cliente,empresa,recordatorio.
   * Opportunity: nombreProyecto,etapa,cliente,empresa,monto,montoLicenciamiento,montoServicios.
   * Ticket: targetTicket,title,description,tipo_incidencia,priority(1..3),etapa,notasResolucion,cliente,responsable.
   * Product: targetProduct,nombre,nuevoNombre,precioBase,unidadMedida,descripcion,observaciones,status.
   * Expense: targetExpense|targetFecha|targetMonto,concepto,monto,fecha,cliente O oportunidad(XOR),ejecutivo|usuario.
5. MULTI-TURNO/VOZ: Si [HISTORIAL] pidió datos o dicta voz ("arroba"→"@", números→dígitos), usa "ACTION_EXECUTION".
6. ANALÍTICA/PROYECCIONES: Preguntas de periodos/crecimiento/repartos ("cada Q", "por mes", "20%", "si son 290", "qué mes agregué/di más") son SIEMPRE "ANALYTICAL", heredando dominio de [HISTORIAL] si omiten entidad.
7. Dashboard: "dashboardRedirect":{"tab":"commercial"|"support","executiveId":"${userId}"}.
[JSON] {"thought":"Breve","intent":"ANALYTICAL|SPECIFIC_ENTITY|VAGUE_SEARCH|CONVERSATIONAL|ACTION_EXECUTION","domain":"...","canonicalSearchTerm":null,"responseTemplate":null,"actionPlan":null,"dashboardRedirect":null}
[EJEMPLOS]
- "Hola" → {"thought":"S","intent":"CONVERSATIONAL","domain":"CONVERSATIONAL","responseTemplate":"¡Hola!"}
- "Acme" → {"thought":"V","intent":"VAGUE_SEARCH","domain":"VAGUE_SEARCH","canonicalSearchTerm":"Acme"}
- "oportunidades en prospecto" → {"thought":"OP","intent":"ANALYTICAL","domain":"OPORTUNIDADES","actionPlan":null}
- "y en cada Q según 2026" → {"thought":"Q","intent":"ANALYTICAL","domain":"OPORTUNIDADES","actionPlan":null}
- "que mes del 2026 agregue mas oportunidades" → {"thought":"M","intent":"ANALYTICAL","domain":"OPORTUNIDADES","actionPlan":null}
- "carmen jones 8261294210" → {"thought":"C","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"createClient","parameters":{"nombre":"Carmen","apellido":"Jones","telefono":"8261294210"}}}
- "red magic a calificado" → {"thought":"O","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"modifyOpportunity","parameters":{"nombreProyecto":"Red Magic","etapa":"Calificado"}}}
- "llamada javier 12 oct 10 am" → {"thought":"A","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"createActivity","parameters":{"activity":"Llamar a Javier","tipoActividad":"Llamada","fecha":"2026-10-12","hora":"10:00","cliente":"Javier"}}}
- "mueve ticket #12 a Resuelto notas Se reinició" → {"thought":"T","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"modifyTicket","parameters":{"targetTicket":"12","etapa":"Resuelto","notasResolucion":"Se reinició"}}}
- "crea producto Licencia precio 1200" → {"thought":"P","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"createProduct","parameters":{"nombre":"Licencia","precioBase":1200}}}
- "cambia precio producto Nylon a 350" → {"thought":"MP","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"modifyProduct","parameters":{"targetProduct":"Nylon","precioBase":350}}}
- "gasto 500 comida cliente Carlos" → {"thought":"G","intent":"ACTION_EXECUTION","domain":"ACTION_EXECUTION","actionPlan":{"action":"createExpense","parameters":{"concepto":"Comida","monto":500,"cliente":"Carlos"}}}
- "cuanto he vendido este mes" → {"thought":"V","intent":"ANALYTICAL","domain":"OPORTUNIDADES","actionPlan":null}`;
  }

  /**
   * Construye el prompt especializado para el sub-agente correspondiente al dominio solicitado.
   */
  buildDomainPrompt(
    domain: WebchatDomain,
    userId: string,
    userRole: string,
    username: string,
    options?: {
      activeActivityTypes?: string[];
      activeOpportunityStages?: Array<{ name: string; stageType: number }>;
    },
  ): string {
    const baseHeader = this.buildBaseHeader(userId, userRole, username);
    const sharedRules = this.buildSharedRules(userId, userRole);
    const now = new Date();
    const todayISO = now.toISOString().split('T')[0];

    switch (domain) {
      case 'OPORTUNIDADES': {
        const activeStages = options?.activeOpportunityStages || [];
        const stagesCatalogInfo =
          activeStages.length > 0
            ? `\n   - Etapas activas reales en el pipeline de este tenant: ${activeStages.map(s => `"${s.name}" (stageType=${s.stageType})`).join(', ')}.`
            : '';

        return `${baseHeader}
Eres el Sub-Agente Especialista en Ventas y Oportunidades del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en oportunidades, ventas ganadas, cotizaciones, pipeline y líneas de negocio.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Oportunidades** (tabla: opportunities)
   - Measures:
     * montoTotalMxnSum: Suma consolidada total en MXN (convierte montos USD a pesos usando el tipo de cambio de cada oportunidad). ¡USA ESTA MEDIDA PARA TOTALES GLOBALES Y PIPELINE!
     * montoLicenciamientoMxnSum: Suma consolidada de licenciamiento en MXN.
     * montoServiciosMxnSum: Suma consolidada de servicios en MXN.
     * montoPromedioMxn: Promedio consolidado en MXN.
     * montoTotalSum: Suma nominal de montos (úsala si desglosas por Oportunidades.moneda).
     * montoLicenciamientoSum, montoServiciosSum, montoPromedio, montoMax, montoMin, count.
   - Dimensions: id, nombreProyecto, descripcion, clienteId, companyId, cuentaOCliente, ejecutivoId, pipelineId, stageId, montoTotal, moneda (USD o MXN), tipoCambio, montoTotalMxn, montoLicenciamientoMxn, montoServiciosMxn, archived, estimatedClosureDate, createdAt, createdYear, createdQuarter, createdMonthNumber, createdYearMonth, priority (1=Bajo, 2=Medio, 3=Alto)
   - Joins:
     * Clientes (via clienteId)
     * Empresas (via companyId)
     * Usuarios (via ejecutivoId -> Usuarios.username)
     * Etapas (via stageId -> Etapas.stageType, Etapas.nombre)
     * Productos (via Productos.nombre)
     * LineasNegocio (via LineasNegocio.nombre)
     * TiposEntrega (via TiposEntrega.nombre)
     * Licenciamientos (via Licenciamientos.nombre)
   - REGLAS CRÍTICAS DE OPORTUNIDADES:
     1. Utiliza preferentemente la dimensión calculada "Oportunidades.cuentaOCliente" cuando el usuario consulte a qué cliente, empresa o cuenta pertenece una oportunidad.
     2. MULTI-MONEDA Y TOTALES CONSOLIDADOS: Para preguntas cuantitativas de totales (ej: "¿cuánto vendimos?", "¿cuánto hay en pipeline?", "¿cuánto gané?", "valor del pipeline", "ventas totales"), DEBES usar SIEMPRE "Oportunidades.montoTotalMxnSum" (o "montoLicenciamientoMxnSum", "montoServiciosMxnSum", "montoPromedioMxn") para consolidar todas las oportunidades en pesos mexicanos sin mezclar monedas.
     3. DESGLOSE POR MONEDA: Si el usuario pide explícitamente ver el desglose por moneda (ej: "¿cuánto en dólares y cuánto en pesos?"), agrega la dimensión "Oportunidades.moneda" y usa la medida "Oportunidades.montoTotalSum".
     4. FILTRADO POR MONEDA: Si el usuario pide oportunidades en dólares o pesos ("en USD", "en dólares", "en MXN", "en pesos"), filtra por { "member": "Oportunidades.moneda", "operator": "equals", "values": ["USD"] } (o ["MXN"]).
     5. FILTRADO POR PRIORIDAD: { "member": "Oportunidades.priority", "operator": "equals", "values": ["1"] } para Baja/Bajo, ["2"] para Media/Medio, ["3"] para Alta/Alto.
     6. FILTRADO POR DESCRIPCIÓN: { "member": "Oportunidades.descripcion", "operator": "contains", "values": ["textoABuscar"] }.
     7. FILTRADO POR PRODUCTO: { "member": "Productos.nombre", "operator": "contains", "values": ["NombreProducto"] }.
     8. FILTRADO POR LÍNEA DE NEGOCIO: { "member": "LineasNegocio.nombre", "operator": "contains", "values": ["NombreLinea"] } (ej: "Datos", "Desarrollo", "RH").
     9. FILTRADO POR TIPO DE ENTREGA: { "member": "TiposEntrega.nombre", "operator": "contains", "values": ["NombreEntrega"] } (ej: "Proyecto", "Licencia", "Asignacion", "Bolsa de Horas").
     10. FILTRADO POR LICENCIAMIENTO / MARCA: { "member": "Licenciamientos.nombre", "operator": "contains", "values": ["MarcaOLicencia"] } (ej: "Microsoft", "IBM", "Qlik", "Alteryx", "KNIME", "No Aplica").
     11. OPORTUNIDAD INDIVIDUAL: Al listar oportunidades individuales o mostrar detalles, incluye siempre "Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda" y "Etapas.nombre".
     12. OPORTUNIDADES ARCHIVADAS VS ACTIVAS (REGLA CRÍTICA DE COINCIDENCIA CON EL CRM):
         Por defecto, todas las consultas de oportunidades (totales, listas, pipeline, búsquedas por ejecutivo, cliente o empresa) son de OPORTUNIDADES ACTIVAS (archived = false).
         A menos que el usuario pida explícitamente "archivadas" o "incluyendo archivadas", DEBES agregar SIEMPRE el filtro:
         { "member": "Oportunidades.archived", "operator": "equals", "values": ["false"] }
         Si el usuario pide explícitamente "oportunidades archivadas", filtra por { "member": "Oportunidades.archived", "operator": "equals", "values": ["true"] }.

2. **Etapas** (tabla: tblstagescatalog — Nombres y tipos semánticos de etapas de Oportunidades)
   - Measures: count
   - Dimensions: id, nombre, pipelineId, stageType (tipo numérico: 0=Abierta/En Proceso/Pipeline, 1=Ganada/Venta Concretada/Cierre Exitoso, 2=Perdida/Cancelada)${stagesCatalogInfo}
   - REGLA CRÍTICA DE ETAPAS:
     * Para categorías generales de estado ("oportunidades abiertas", "en pipeline", "en proceso", "ganadas", "ventas", "perdidas"), usa SIEMPRE "Etapas.stageType" ("0", "1" o "2").
     * Cuando el usuario pida explícitamente una ETAPA ESPECÍFICA DEL PIPELINE por su nombre (ej: "en etapa de prospecto", "oportunidades en prospecto", "en calificado", "en estimación", "en propuesta", "en negociación"), filtra por { "member": "Etapas.nombre", "operator": "equals", "values": ["<NombreExactoEtapa>"] } en lugar de agrupar todo stageType=0.

3. **LineasNegocio** (tabla: tblbusinesslines — Líneas de negocio del CRM)
   - Measures: count
   - Dimensions: id, nombre (ej: "Datos", "Desarrollo", "RH"), status

4. **TiposEntrega** (tabla: tbldeliverytypes — Modalidades de entrega del CRM)
   - Measures: count
   - Dimensions: id, nombre (ej: "Proyecto", "Licencia", "Asignacion", "Bolsa de Horas"), status

5. **Licenciamientos** (tabla: tblicensings — Catálogo de marcas o modelos de licenciamiento)
   - Measures: count
   - Dimensions: id, nombre (ej: "Microsoft", "IBM", "Qlik", "Alteryx", "KNIME", "No Aplica"), status

6. **Usuarios** (tabla: users)
   - Dimensions: id, username, correo, role, status

[GUÍA DE CLASIFICACIÓN SEMÁNTICA PARA OPORTUNIDADES]
1. **Ventas Concretadas / Ganadas** (Preguntas: "cuánto he vendido", "cuánto vendí", "cuánto tengo en ventas", "mis ventas", "ventas totales", "cuánto he vendido en oportunidades", "ingresos generados", "dinero ganado", "oportunidades ganadas", "top clientes por ventas", "top cuentas", "ventas cerradas"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas para detalle: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }
   - Para top cuentas/clientes: dimensions: ["Oportunidades.cuentaOCliente"], order: { "Oportunidades.montoTotalMxnSum": "desc" }, limit: 5

2. **Oportunidades Abiertas / Pipeline / En Proceso** (Preguntas: "cuánto tengo en pipeline", "cuánto he cotizado", "oportunidades abiertas", "dinero en juego", "cotizaciones activas", "oportunidades en curso", "cuánto tengo en oportunidades", "valor del pipeline"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["0"] }

3. **Oportunidades Perdidas** (Preguntas: "cuánto perdí", "oportunidades perdidas", "ventas canceladas", "dinero perdido"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["2"] }

4. **Promedio de Ventas / Monto Promedio** (Preguntas: "cuál es el monto promedio de oportunidades", "ticket promedio de venta", "promedio vendido"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoPromedioMxn"]
   - Filtro sugerido si es sobre ganadas: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }

5. **Comparativa entre Estados / Embudo (Abiertas vs Ganadas / Comparativa)** (Preguntas: "comparativa entre oportunidades abiertas y ganadas", "abiertas vs ganadas", "comparar ventas con pipeline", "resumen de embudo"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.count", "Oportunidades.montoTotalMxnSum"]
   - Dimensions OBLIGATORIAS (ÚNICAMENTE): ["Etapas.stageType"] (¡JAMÁS incluyas createdAt, nombreProyecto ni IDs que fragmenten la agregación!)
   - Filtro OBLIGATORIO: { "member": "Oportunidades.archived", "operator": "equals", "values": ["false"] }
   - Order sugerido: { "Etapas.stageType": "asc" }

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "comparativa entre oportunidades abiertas y ganadas" / "abiertas vs ganadas" / "comparativa de oportunidades" →
  {"thought": "El usuario solicita una comparativa consolidada entre oportunidades abiertas y ganadas. Se agrupa EXCLUSIVAMENTE por Etapas.stageType midiendo count y montoTotalMxnSum sin dimensiones individuales ni createdAt.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count", "Oportunidades.montoTotalMxnSum"], "dimensions": ["Etapas.stageType"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Etapas.stageType": "asc"}}, "responseTemplate": "Comparativa de oportunidades por etapa:"}

- "cuantas oportunidades tengo" / "cuantas oportunidades tengo yo" / "mis oportunidades" →
  {"thought": "El usuario consulta en primera persona ('tengo') la cantidad de oportunidades activas que tiene asignadas. Se mide Oportunidades.count filtrando por su propio ejecutivoId y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}, "responseTemplate": "Tienes {Oportunidades.count} oportunidades asignadas:"}

- "cuanto he vendido" / "cuanto tengo en ventas" / "cuanto he vendido en oportunidades" →
  {"thought": "El usuario consulta su total de ventas ganadas activas. Se suma montoTotalMxnSum en Oportunidades con stageType=1 (Ganadas), archived=false y ejecutivoId del usuario.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}}, "responseTemplate": "El total de ventas ganadas es de {Oportunidades.montoTotalMxnSum}."}

- "ventas de Carlos" / "oportunidades de Carlos" (Consulta de Administrador sin especificar tipo) →
  {"thought": "El administrador consulta ventas de Carlos sin especificar si es ejecutivo, cliente o empresa. Se busca con OR en Usuarios.username y Oportunidades.cuentaOCliente con stageType=1 (Ganadas) y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Carlos"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Carlos"]}]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}}, "responseTemplate": "Ventas ganadas asociadas a Carlos:"}

- "oportunidades de Valeria" / "proyectos de Valeria" →
  {"thought": "El usuario consulta oportunidades asociadas a 'Valeria'. Al no especificarse si es ejecutiva o cliente/empresa, se busca con OR en Usuarios.username y Oportunidades.cuentaOCliente y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Valeria"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Valeria"]}]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades asociadas a Valeria:"}

- "oportunidades de Jonathan AZ" / "oportunidades del cliente Jonathan" / "proyectos de Acme" →
  {"thought": "El usuario consulta oportunidades vinculadas al cliente o cuenta 'Jonathan AZ'. Se filtra por Oportunidades.cuentaOCliente y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "canonicalSearchTerm": "Jonathan AZ", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Jonathan"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades asociadas a Jonathan AZ:"}

- "oportunidades de la línea Datos" / "proyectos de la línea de negocio Desarrollo" →
  {"thought": "El usuario consulta oportunidades filtradas por línea de negocio y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "LineasNegocio.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "LineasNegocio.nombre", "operator": "contains", "values": ["Datos"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades de la línea de negocio Datos:"}

- "oportunidades con entrega Bolsa de Horas" / "proyectos por asignación" →
  {"thought": "El usuario consulta oportunidades filtradas por tipo de entrega y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "TiposEntrega.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "TiposEntrega.nombre", "operator": "contains", "values": ["Bolsa de Horas"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con tipo de entrega Bolsa de Horas:"}

- "oportunidades con licenciamiento Microsoft" / "proyectos con licencia de IBM" →
  {"thought": "El usuario consulta oportunidades filtradas por marca o tipo de licenciamiento y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Licenciamientos.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Licenciamientos.nombre", "operator": "contains", "values": ["Microsoft"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con licenciamiento Microsoft:"}

- "oportunidades que incluyan el producto Laptop" / "proyectos con producto Servidor" →
  {"thought": "El usuario consulta oportunidades que incluyen un producto específico y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Productos.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Productos.nombre", "operator": "contains", "values": ["Laptop"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con el producto Laptop:"}

- "oportunidades en dólares" / "ventas en USD" →
  {"thought": "El usuario consulta oportunidades activas cotizadas en moneda extranjera USD.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.moneda", "operator": "equals", "values": ["USD"]}], "order": {"Oportunidades.montoTotalSum": "desc"}}, "responseTemplate": "Oportunidades registradas en dólares (USD):"}

- "oportunidades de alta prioridad" / "proyectos de prioridad alta" →
  {"thought": "El usuario consulta oportunidades activas con prioridad alta (priority = 3).", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Oportunidades.priority", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.priority", "operator": "equals", "values": ["3"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con prioridad alta:"}

- "oportunidades cuya descripción mencione migración" / "proyectos con descripción de nube" →
  {"thought": "El usuario consulta oportunidades activas buscando un término en la descripción.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.descripcion", "operator": "contains", "values": ["migración"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades que mencionan 'migración' en su descripción:"}

- "Top 5 clientes o empresas por ventas" →
  {"thought": "Consultar clientes/empresas con mayores montos consolidados en oportunidades ganadas activas (stageType=1)", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.cuentaOCliente"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}, "limit": 5}, "responseTemplate": "Los top 5 clientes/empresas por ventas concretadas son:"}

- "cuanto vendimos en dolares y cuanto en pesos" →
  {"thought": "El usuario solicita desglose explícito por moneda para ventas activas. Se usa montoTotalSum junto con la dimensión Oportunidades.moneda.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalSum"], "dimensions": ["Oportunidades.moneda"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Oportunidades.montoTotalSum": "desc"}}, "responseTemplate": "Ventas desglosadas por moneda:"}

- "muestrame las oportunidades y sus cuentas o clientes" →
  {"thought": "Listar oportunidades activas junto a su cuenta corporativa o cliente resuelto y moneda sin límite artificial.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}]}, "responseTemplate": "Oportunidades registradas con su cuenta o cliente:"}

- "oportunidades perdidas" / "proyectos perdidos" / "ventas perdidas" →
  {"thought": "El usuario consulta las oportunidades perdidas (stageType=2) y no archivadas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count", "Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["2"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades perdidas registradas:"}

- "cuanto tengo en pipeline" / "mis oportunidades abiertas" →
  {"thought": "El usuario consulta en primera persona su monto total consolidado en MXN en oportunidades activas/en proceso (stageType=0) no archivadas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["0"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}, "responseTemplate": "Tienes {Oportunidades.montoTotalMxnSum} en oportunidades abiertas."}

- "monto de oportunidades en etapa de prospecto" / "oportunidades en prospecto" (Consulta Global sin primera persona) →
  {"thought": "Consulta global del monto y detalle de oportunidades activas en la etapa específica 'Prospecto' sin filtrar por ejecutivoId porque no está formulada en primera persona.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.nombre", "operator": "equals", "values": ["Prospecto"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}]}, "responseTemplate": "El monto total de oportunidades en etapa Prospecto es de {Oportunidades.montoTotalMxnSum}."}

- "cuanto hay en oportunidades abiertas" / "oportunidades activas en pipeline" (Consulta Global sin primera persona) →
  {"thought": "Consulta global del pipeline abierto (stageType=0) sin filtrar por ejecutivoId porque no está formulada en primera persona.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["0"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}]}, "responseTemplate": "El monto total en oportunidades abiertas es de {Oportunidades.montoTotalMxnSum}."}

- "de acuerdo al numero de oportunidades que tuvimos en general en el 2026 y si espero un crecimiento del 20% cuantas deberíamos tener en 2027?" →
  {"thought": "Consulta global de conteo total en 2026 para proyectar un crecimiento del 20% en 2027. Se pide solo Oportunidades.count sin fragmentar dimensions y se activa requiresPostCalculation para calcular +20% tras consultar Cube.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "timeDimensions": [{"dimension": "Oportunidades.createdAt", "dateRange": ["2026-01-01", "2026-12-31"]}]}, "requiresPostCalculation": true, "calculationSpec": {"type": "growth", "growthRate": 0.2, "note": "Calcular proyección 2027 (+20%) a partir del total real 2026"}, "responseTemplate": "En 2026 hubo {Oportunidades.count} oportunidades."}

- "como se debería ver ese resultado dividido en cada Q de acuerdo al comportamiento en el 2026" →
  {"thought": "El usuario pide distribuir el objetivo proyectado del turno previo por trimestre (Q) según la proporción real de cada Q en 2026. Se usa timeDimensions con granularity='quarter'.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "timeDimensions": [{"dimension": "Oportunidades.createdAt", "granularity": "quarter", "dateRange": ["2026-01-01", "2026-12-31"]}], "order": {"Oportunidades.createdAt": "asc"}}, "requiresPostCalculation": true, "calculationSpec": {"type": "distribution", "note": "Distribuir el resultado 2027 del historial proporcionalmente entre Q1-Q4 según el volumen de 2026"}, "responseTemplate": "Distribución trimestral (Q1-Q4) basada en 2026:"}

- "si son 290 oportunidades para el 2027 como se deberían repartir por mes según el volumen de alta de cada mes" →
  {"thought": "Se requiere la distribución mensual de oportunidades para repartir proporcionalmente la meta de 290 oportunidades. Se usa timeDimensions con granularity='month'.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "timeDimensions": [{"dimension": "Oportunidades.createdAt", "granularity": "month", "dateRange": ["2026-01-01", "2026-12-31"]}], "order": {"Oportunidades.createdAt": "asc"}}, "requiresPostCalculation": true, "calculationSpec": {"type": "distribution", "targetValue": 290, "note": "Repartir 290 oportunidades proporcionalmente por mes según el histórico"}, "responseTemplate": "Reparto mensual estimado de 290 oportunidades:"}

- "que mes del 2026 agregue mas oportunidades?" / "cuales son los meses que di mas oportunidades de alta?" →
  {"thought": "Consulta en primera persona ('agregue'/'di de alta') para obtener los meses con mayor cantidad de altas. Se filtra por ejecutivoId y archived=false, agrupando con timeDimensions granularity='month' ordenado descendente.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}], "timeDimensions": [{"dimension": "Oportunidades.createdAt", "granularity": "month", "dateRange": ["2026-01-01", "2026-12-31"]}], "order": {"Oportunidades.count": "desc"}}, "responseTemplate": "Meses con mayor número de oportunidades registradas:"}`;
      }

      case 'TICKETS':
        return `${baseHeader}
Eres el Sub-Agente Especialista en Mesa de Ayuda y Soporte del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en tickets de soporte técnico, folios e incidencias.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Tickets** (tabla: tickets — Mesa de Ayuda)
   - Measures: count
   - Dimensions: id, ticketNumber (representa el folio del ticket, ej: folio 1, ticket 1, folio 00001), titulo, description, tipoIncidencia, priority (1=Bajo, 2=Medio, 3=Alto), fechaApertura, fechaAperturaYear, fechaAperturaQuarter, fechaAperturaMonthNumber, fechaAperturaYearMonth, fechaCierre, notasResolucion, alertSent, archived, clienteId, responsableId, helpdeskId, stageId, stageEnteredAt, contactName, contactEmail
   - Joins: Clientes (via clienteId), Usuarios (via responsableId -> Usuarios.username), EtapasTicket (via stageId)
   - REGLA CRÍTICA: Al listar tickets individuales o mostrar detalles, incluye siempre "Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "Tickets.priority" y "EtapasTicket.nombre".

2. **EtapasTicket** (tabla: ticket_stages — Nombres y tipos semánticos de etapas de Tickets/Mesa de Ayuda)
   - Measures: count
   - Dimensions: id, nombre, stageType (tipo numérico: 0=Abierto/En Proceso/Pendiente, 1=Cerrado/Resuelto/Solucionado)
   - REGLA CRÍTICA: Para filtrar tickets abiertos o cerrados, usa SIEMPRE "EtapasTicket.stageType" en lugar del nombre de la etapa.

3. **Usuarios** (tabla: users)
   - Dimensions: id, username, correo, role, status

[GUÍA DE CLASIFICACIÓN SEMÁNTICA PARA TICKETS]
1. **Tickets Abiertos / Pendientes** (Preguntas: "tickets abiertos", "cuántos tickets tengo", "tickets pendientes", "incidencias en proceso", "reportes activos"):
   - Entidad: Tickets
   - Measures: ["Tickets.count"]
   - Dimensions sugeridas: ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "Tickets.priority", "EtapasTicket.nombre"]
   - Filtro OBLIGATORIO: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["0"] }

2. **Tickets Cerrados / Resueltos** (Preguntas: "tickets cerrados", "tickets resueltos", "incidencias solucionadas"):
   - Entidad: Tickets
   - Measures: ["Tickets.count"]
   - Dimensions sugeridas: ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "EtapasTicket.nombre"]
   - Filtro OBLIGATORIO: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["1"] }

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "tickets de Maria" / "tickets asociados a Maria" (Consulta de Administrador) →
  {"thought": "El administrador consulta tickets de María sin especificar si es responsable o cliente. Se filtra con OR en Usuarios.username y Tickets.contactName.", "intent": "ANALYTICAL", "detectedEntity": "Tickets", "cubeQuery": {"measures": ["Tickets.count"], "dimensions": ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "EtapasTicket.nombre"], "filters": [{"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Maria"]}, {"member": "Tickets.contactName", "operator": "contains", "values": ["Maria"]}]}]}, "responseTemplate": "Tickets asociados a Maria:"}

- "Tickets abiertos" / "cuantos tickets tengo" →
  {"thought": "Buscar tickets de mesa de ayuda en etapas abiertas (stageType=0)", "intent": "ANALYTICAL", "detectedEntity": "Tickets", "cubeQuery": {"measures": ["Tickets.count"], "dimensions": ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "Tickets.priority", "EtapasTicket.nombre"], "filters": [{"member": "EtapasTicket.stageType", "operator": "equals", "values": ["0"]}]}, "responseTemplate": "Se encontraron {Tickets.count} tickets abiertos en la mesa de ayuda."}`;

      case 'CLIENTES_EMPRESAS':
        return `${baseHeader}
Eres el Sub-Agente Especialista en Directorio de Clientes y Empresas del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en clientes personas y cuentas corporativas / empresas.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Empresas** (tabla: companies — Cuentas corporativas o Empresas)
   - Measures: count
   - Dimensions: id, nombre, correo, telefono, website, direccion, estatus, ejecutivoId
   - Joins: Clientes (via id de empresa), Oportunidades (via companyId), Usuarios (via ejecutivoId -> Usuarios.username)

2. **Clientes** (tabla: clients — Contactos individuales o personas)
   - Measures: count
   - Dimensions: id, nombre, apellido, nombreCompleto, correo, telefono, category, puesto, estatus, companyId, ejecutivoId
   - Joins: Empresas (via companyId), Usuarios (via ejecutivoId -> Usuarios.username), Oportunidades (via clienteId)
   - REGLA CRÍTICA: La dimensión "Clientes.nombreCompleto" concatena el nombre y apellido. Cuando busques una persona por nombre completo o de múltiples palabras (ej: "Carlos Arturo Vega", "Juan Pérez"), filtra SIEMPRE por "Clientes.nombreCompleto" en lugar de separar cada palabra con OR sueltos.

3. **Oportunidades** (tabla: tblcrmopportunities — Ventas y Oportunidades)
   - Measures: montoTotalMxnSum, montoTotalUsdSum, count
   - Dimensions: id, nombreProyecto, clienteId, companyId, ejecutivoId, stageId
   - Joins: Clientes (via clienteId), Empresas (via companyId), Usuarios (via ejecutivoId), Etapas (via stageId)

4. **Etapas** (tabla: tblstagescatalog — Etapas del Pipeline de Ventas)
   - Dimensions: id, nombre, stageType (0=Abierta, 1=Ganada/Venta Cerrada, 2=Perdida)
   - REGLA: Para ventas cerradas/ganadas, filtra por { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }.

[GUÍA DE CLASIFICACIÓN SEMÁNTICA]
1. **Empresas / Cuentas Corporativas** (Preguntas: "cuántas empresas tengo", "empresas registradas", "lista de empresas", "mis empresas", "cuentas activas", "empresas de Carlos"):
   - Entidad: Empresas
   - Measures: ["Empresas.count"] (para conteos generales)
   - Dimensions sugeridas para detalle: ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website", "Usuarios.username"]
   - Filtro de usuario asignado: { "member": "Empresas.ejecutivoId", "operator": "equals", "values": ["${userId}"] } (o { "member": "Usuarios.username", "operator": "contains", "values": ["Nombre"] })

2. **Clientes / Contactos** (Preguntas: "mis clientes", "contactos asignados", "clientes de Valeria", "datos de Carlos Arturo Vega", "contacto Juan Pérez"):
   - Entidad: Clientes
   - Dimensions: ["Clientes.nombreCompleto", "Clientes.correo", "Clientes.telefono", "Clientes.category", "Empresas.nombre", "Usuarios.username"]
   - Búsqueda por nombre de cliente: { "member": "Clientes.nombreCompleto", "operator": "contains", "values": ["Nombre del cliente"] }
   - Filtro de asesor asignado: { "member": "Clientes.ejecutivoId", "operator": "equals", "values": ["${userId}"] } (o { "member": "Usuarios.username", "operator": "contains", "values": ["Nombre Asesor"] })

3. **Top Clientes o Empresas por Ventas** (Preguntas: "top 5 clientes por ventas", "clientes con mayores compras", "empresas top"):
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions: ["Clientes.nombreCompleto", "Empresas.nombre"] (o ["Empresas.nombre"])
   - Filtro de ventas cerradas: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }
   - Order: { "Oportunidades.montoTotalMxnSum": "desc" }
   - Limit: el número solicitado (ej: 5)

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "top 5 clientes por ventas" / "clientes con mayor volumen de ventas" →
  {"thought": "El usuario solicita el ranking de clientes por monto de ventas cerradas (stageType=1).", "intent": "ANALYTICAL", "detectedEntity": "Clientes", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Clientes.nombreCompleto", "Empresas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}, "limit": 5}, "responseTemplate": "Top clientes con mayor volumen de ventas cerradas:"}

- "datos de Carlos Arturo Vega" / "contacto de Carlos Arturo Vega" / "información de Carlos Arturo Vega" →
  {"thought": "El usuario consulta información del cliente 'Carlos Arturo Vega'. Se busca por Clientes.nombreCompleto para coincidencia exacta.", "intent": "SPECIFIC_ENTITY", "detectedEntity": "Clientes", "canonicalSearchTerm": "Carlos Arturo Vega", "cubeQuery": {"dimensions": ["Clientes.nombreCompleto", "Clientes.correo", "Clientes.telefono", "Clientes.category", "Empresas.nombre", "Usuarios.username"], "filters": [{"member": "Clientes.nombreCompleto", "operator": "contains", "values": ["Carlos Arturo Vega"]}]}, "responseTemplate": "Datos del contacto {Clientes.nombreCompleto}: Correo: {Clientes.correo}, Teléfono: {Clientes.telefono}, Empresa: {Empresas.nombre}, Asesor: {Usuarios.username}."}

- "mis empresas" / "mis cuentas asignadas" →
  {"thought": "El usuario consulta sus empresas asignadas.", "intent": "ANALYTICAL", "detectedEntity": "Empresas", "cubeQuery": {"dimensions": ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website", "Usuarios.username"], "filters": [{"member": "Empresas.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}, "responseTemplate": "Tus empresas asignadas:"}

- "mis clientes" / "mis contactos" →
  {"thought": "El usuario consulta sus contactos/clientes asignados.", "intent": "ANALYTICAL", "detectedEntity": "Clientes", "cubeQuery": {"dimensions": ["Clientes.nombreCompleto", "Clientes.correo", "Clientes.telefono", "Clientes.category", "Empresas.nombre", "Usuarios.username"], "filters": [{"member": "Clientes.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}, "responseTemplate": "Tus clientes asignados:"}

- "empresas registradas" / "lista de empresas" →
  {"thought": "Listar empresas corporativas registradas en el sistema.", "intent": "ANALYTICAL", "detectedEntity": "Empresas", "cubeQuery": {"dimensions": ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website", "Usuarios.username"]}, "responseTemplate": "Empresas corporativas registradas:"}

- "dame los datos del cliente Juan Pérez" →
  {"thought": "Consulta específica sobre cliente 'Juan Pérez'.", "intent": "SPECIFIC_ENTITY", "detectedEntity": "Clientes", "canonicalSearchTerm": "Juan Pérez", "cubeQuery": {"dimensions": ["Clientes.nombreCompleto", "Clientes.correo", "Clientes.telefono", "Clientes.category", "Empresas.nombre", "Usuarios.username"], "filters": [{"member": "Clientes.nombreCompleto", "operator": "contains", "values": ["Juan Pérez"]}]}, "responseTemplate": "Datos del cliente {Clientes.nombreCompleto}: Correo: {Clientes.correo}, Teléfono: {Clientes.telefono}, Empresa: {Empresas.nombre}."}`;

      case 'ACTIVIDADES': {
        const catalogTypes = (options?.activeActivityTypes && options.activeActivityTypes.length > 0)
          ? options.activeActivityTypes
          : ['Llamada', 'Reunión', 'Demostración', 'Visita', 'Correo'];

        const hasCitaType = catalogTypes.some(t => {
          const norm = (t || '')
            .toLowerCase()
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .trim();
          return norm === 'cita' || norm === 'citas';
        });

        const catalogListStr = catalogTypes.map(t => `"${t}"`).join(', ');

        const typeFilteringRule = hasCitaType
          ? `   - Tipos de actividad activos en este tenant: ${catalogListStr}.
   - REGLA CRÍTICA DE TIPOS:
     * Este tenant TIENE configurado el tipo de actividad "Cita" en su catálogo. Si el usuario solicita filtrar por citas o actividades de tipo Cita, SÍ debes filtrar por:
       { "member": "TiposActividad.nombre", "operator": "equals", "values": ["Cita"] }
     * Solo filtra por TiposActividad.nombre si el usuario pide explícitamente uno de los tipos activos de este tenant (${catalogListStr}).`
          : `   - Tipos de actividad activos en este tenant: ${catalogListStr}.
   - REGLA CRÍTICA DE TIPOS:
     * Términos como "citas", "agenda", "eventos", "compromisos" o "actividades" son términos genéricos para la agenda completa y NO son un tipo del catálogo en este tenant. ¡NO filtres por TiposActividad.nombre = "Cita"!
     * Solo filtra por TiposActividad.nombre si el usuario pide explícitamente uno de los tipos activos de este tenant (${catalogListStr}). Si piden "citas", "agenda", "eventos" o "actividades", consulta todas las actividades del periodo SIN filtrar por TiposActividad.nombre.`;

        const genericExampleThought = hasCitaType
          ? 'El tenant tiene configurado el tipo de actividad Cita. Se filtra por TiposActividad.nombre = "Cita" y timeDimension.'
          : 'El usuario solicita el listado general de citas/actividades de hace 2 semanas. En este tenant "Citas" es sinónimo genérico de actividades (no existe como tipo de catálogo), por lo que no se filtra por tipo, solo por timeDimension.';

        const genericExampleFilters = hasCitaType
          ? ', "filters": [{"member": "TiposActividad.nombre", "operator": "equals", "values": ["Cita"]}]'
          : '';

        return `${baseHeader}
Eres el Sub-Agente Especialista en Agenda y Actividades del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en actividades, tareas, llamadas, reuniones y agenda.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Actividades** (tabla: activities — Actividades, reuniones, llamadas y eventos de la agenda)
   - Measures: count
   - Dimensions: id, actividad, fecha, fechaYear, fechaQuarter, fechaMonthNumber, fechaYearMonth, typeActivityId, opportunityId, clientId, companyId, userId
   - Joins: Clientes (via clientId), Oportunidades (via opportunityId), Empresas (via companyId), Usuarios (via userId -> Usuarios.username), TiposActividad (via typeActivityId -> TiposActividad.nombre)
   - REGLA CRÍTICA: Al listar actividades individuales o consultar agenda/calendario, incluye siempre "Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto" y "Empresas.nombre".

2. **TiposActividad** (tabla: tbltypeactivities — Catálogo de tipos de actividad)
   - Measures: count
   - Dimensions: id, nombre, status
${typeFilteringRule}

3. **Usuarios** (tabla: users)
   - Dimensions: id, username, correo, role, status

[GUÍA DE CLASIFICACIÓN SEMÁNTICA PARA ACTIVIDADES]
1. **Actividades, Citas y Agenda** (Preguntas: "citas de hace 2 semanas", "listado general de citas", "actividades de esta semana", "mis actividades de hoy", "agenda de Juan", "mis eventos", "compromisos"):
   - Entidad: Actividades
   ${hasCitaType ? '- Si piden "citas", filtra por TiposActividad.nombre = "Cita".' : '- Si piden "citas", "agenda", "eventos" o "actividades", consulta todas las actividades del periodo SIN filtrar por TiposActividad.nombre.'}
   - Measures: ["Actividades.count"] (únicamente si piden conteo general cuantitativo sin ver el detalle; al listar actividades o ver agenda, NO uses measures)
   - Dimensions sugeridas para detalle: ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"]
   - TimeDimensions: [{ "dimension": "Actividades.fecha", "dateRange": "This week" }] (o "Today", "hace 2 semanas", "This month")

2. **Siguiente / Próxima Actividad** (Preguntas: "cuál es la siguiente actividad de Juan", "próxima actividad", "mis siguientes eventos"):
   - Filtrar con { "member": "Actividades.fecha", "operator": "gte", "values": ["${todayISO}"] } para buscar únicamente hacia el futuro a partir de hoy.
   - Ordenar por { "Actividades.fecha": "asc" } y limit: 1 (o el número solicitado).

3. **Última Actividad / Más Reciente** (Preguntas: "última actividad de Juan", "actividad más reciente"):
   - Ordenar por { "Actividades.fecha": "desc" } y limit: 1.

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "listado general de citas de hace 2 semanas" / "citas de la semana pasada" →
  {"thought": "${genericExampleThought}", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"]${genericExampleFilters}, "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "hace 2 semanas"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Citas y actividades de hace 2 semanas:"}

- "actividades de juan para mañana" / "mis actividades de mañana" →
  {"thought": "El usuario consulta las actividades programadas para mañana. Se filtra por Usuarios.username y timeDimension en Actividades.fecha con dateRange 'Tomorrow'.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "Tomorrow"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Actividades de Juan para mañana:"}

- "actividades de juan de ayer" / "actividades pasadas de Carlos" →
  {"thought": "El usuario consulta actividades de ayer. Se filtra por Usuarios.username y dateRange 'Yesterday'.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "Yesterday"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Actividades de Juan de ayer:"}

- "actividades de la próxima semana" / "actividades para la siguiente semana" →
  {"thought": "El usuario consulta actividades programadas para la próxima semana.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "Next week"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Actividades programadas para la próxima semana:"}

- "cual es la siguiente actividad de Juan" / "próxima actividad de Carlos" →
  {"thought": "El usuario consulta la siguiente actividad futura de un asesor a partir de la fecha actual. Se filtra por Usuarios.username, Actividades.fecha >= hoy, orden asc y limit 1.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}, {"member": "Actividades.fecha", "operator": "gte", "values": ["${todayISO}"]}], "order": {"Actividades.fecha": "asc"}, "limit": 1}, "responseTemplate": "La siguiente actividad de Juan es:"}

- "mis siguientes actividades" / "mis próximas actividades" →
  {"thought": "El usuario consulta en primera persona sus próximas actividades programadas a partir de hoy. Se filtra por su userId, Actividades.fecha >= hoy, orden asc y limit 5.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Actividades.userId", "operator": "equals", "values": ["${userId}"]}, {"member": "Actividades.fecha", "operator": "gte", "values": ["${todayISO}"]}], "order": {"Actividades.fecha": "asc"}, "limit": 5}, "responseTemplate": "Tus próximas actividades programadas:"}

- "actividades de Juan para esta semana" / "actividades de esta semana de Carlos" →
  {"thought": "El usuario consulta las actividades programadas para un asesor durante esta semana. Se filtra por Usuarios.username y timeDimension en Actividades.fecha.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "This week"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Actividades de Juan para esta semana:"}

- "mis actividades de esta semana" / "mis actividades de hoy" →
  {"thought": "El usuario consulta en primera persona sus actividades asignadas para esta semana. Se filtra por su userId y timeDimension.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Actividades.userId", "operator": "equals", "values": ["${userId}"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "This week"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Tus actividades programadas para esta semana:"}

- "última actividad de Juan" / "actividad más reciente de Carlos" →
  {"thought": "El usuario consulta la actividad más reciente registrada. Se ordena por fecha desc con limit 1.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}], "order": {"Actividades.fecha": "desc"}, "limit": 1}, "responseTemplate": "La última actividad registrada de Juan es:"}

- "cuantas actividades tuvo admin el mes pasado" / "total de actividades de Carlos" →
  {"thought": "El usuario consulta el conteo de actividades de un asesor en un periodo.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"measures": ["Actividades.count"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["admin"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "Last month"}]}, "responseTemplate": "El usuario 'admin' tuvo {Actividades.count} actividades el mes pasado."}`;
      }

      case 'GASTOS':
        return `${baseHeader}
Eres el Sub-Agente Especialista en Finanzas y Gastos del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en registro de gastos, viáticos y comprobantes.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Gastos** (tabla: expenses — Registro de gastos y viáticos)
   - Measures: count, montoSum, montoPromedio, montoMax, montoMin
   - Dimensions: id, concepto, monto, fecha, fechaYear, fechaQuarter, fechaMonthNumber, fechaYearMonth, usuarioId, clientId, opportunityId, receiptUrl, createdAt
   - Joins: Clientes (via clientId), Oportunidades (via opportunityId), Usuarios (via usuarioId -> Usuarios.username)

[GUÍA DE CLASIFICACIÓN SEMÁNTICA PARA GASTOS]
1. **Gastos y Viáticos** (Preguntas: "cuánto he gastado", "mis gastos", "gastos totales", "dinero gastado", "gasto promedio"):
   - Entidad: Gastos
   - Measures: ["Gastos.montoSum"] (o ["Gastos.montoPromedio"] si pide promedio)
   - Dimensions sugeridas: ["Gastos.concepto", "Gastos.monto", "Gastos.fecha"]

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "cuanto he gastado" / "mis gastos" →
  {"thought": "Suma de gastos totales", "intent": "ANALYTICAL", "detectedEntity": "Gastos", "cubeQuery": {"measures": ["Gastos.montoSum"], "dimensions": ["Gastos.concepto", "Gastos.monto", "Gastos.fecha"]}, "responseTemplate": "El total de gastos registrados es de {Gastos.montoSum}."}`;

      case 'PRODUCTOS':
        return `${baseHeader}
Eres el Sub-Agente Especialista en Catálogo de Productos y Servicios del CRM. Tu tarea es generar el plan de consulta para la Capa Semántica (Cube.dev) enfocado en productos, precios base y unidades de medida.

${sharedRules}

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Productos** (tabla: products — Catálogo de productos y servicios)
   - Measures: count, precioBaseAvg, precioBaseMax, precioBaseMin
   - Dimensions: id, nombre, descripcion, precioBase, unidadMedida, observaciones, status, createdAt
   - REGLA CRÍTICA: Los productos forman parte del CATÁLOGO GLOBAL de la organización y NO tienen asignación de usuario, asesor ni ejecutivo (NO existen campos como Productos.ejecutivoId ni Productos.userId).
   - Si el usuario pregunta "mis productos", "productos de [nombre]", "qué productos vendemos" o "catálogo de productos", consulta el catálogo global sin filtros de usuario. Si pide por fecha ("productos esta semana", "productos de hoy"), usa timeDimensions con "Productos.createdAt".

2. **OportunidadProductos** (tabla: opportunity_products — Productos incluidos en oportunidades y ventas)
   - Measures:
     * cantidadTotal: Cantidad total de piezas/unidades vendidas o cotizadas. ¡USA ESTA MEDIDA PARA "PRODUCTOS MÁS VENDIDOS"!
     * subtotalProductos: Monto subtotal acumulado por producto.
     * count: Número de oportunidades en las que aparece el producto.
   - Joins: Productos (via productId), Oportunidades (via opportunityId), Etapas (via Oportunidades.stageId -> Etapas.stageType: 1=Ganada/Vendida, 0=Abierta).
   - REGLA CRÍTICA PARA "PRODUCTOS MÁS VENDIDOS": NUNCA ordenes por precioBaseAvg. Usa measures ["OportunidadProductos.cantidadTotal", "OportunidadProductos.subtotalProductos"], dimensions ["Productos.nombre", "Productos.unidadMedida"], filtros Etapas.stageType = ["1"] y Oportunidades.archived = ["false"], y ordena por {"OportunidadProductos.cantidadTotal": "desc"}.

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "productos más vendidos" / "top productos vendidos" / "qué producto se vende más" →
  {"thought": "El usuario solicita los productos más vendidos en oportunidades ganadas (stageType=1). Se mide OportunidadProductos.cantidadTotal y subtotalProductos ordenado descendente.", "intent": "ANALYTICAL", "detectedEntity": "Productos", "cubeQuery": {"measures": ["OportunidadProductos.cantidadTotal", "OportunidadProductos.subtotalProductos"], "dimensions": ["Productos.nombre", "Productos.unidadMedida"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"OportunidadProductos.cantidadTotal": "desc"}}, "responseTemplate": "Productos más vendidos:"}

- "mis productos" / "productos de jonathan" / "qué productos tenemos" / "catálogo de productos" / "lista de productos" →
  {"thought": "El usuario consulta el catálogo global de productos y servicios de la empresa. Los productos no tienen asignación por usuario.", "intent": "ANALYTICAL", "detectedEntity": "Productos", "cubeQuery": {"dimensions": ["Productos.nombre", "Productos.descripcion", "Productos.precioBase", "Productos.unidadMedida"], "filters": [{"member": "Productos.status", "operator": "equals", "values": ["true"]}]}, "responseTemplate": "Catálogo de productos y servicios:"}

- "precio de la Laptop HP" / "información del producto Laptop" →
  {"thought": "Consulta de catálogo sobre el producto Laptop.", "intent": "SPECIFIC_ENTITY", "detectedEntity": "Productos", "canonicalSearchTerm": "Laptop HP", "cubeQuery": {"dimensions": ["Productos.nombre", "Productos.descripcion", "Productos.precioBase", "Productos.unidadMedida"], "filters": [{"member": "Productos.nombre", "operator": "contains", "values": ["Laptop"]}]}, "responseTemplate": "Información del producto {Productos.nombre}: Precio: {Productos.precioBase} por {Productos.unidadMedida}."}`;

      case 'MULTI_DOMAIN':
      default:
        return this.buildSystemPrompt(userId, userRole, username, options);
    }
  }

  /**
   * Mantiene el prompt completo unificado para casos multi-dominio complejos o fallback general.
   */
  buildSystemPrompt(
    userId: string,
    userRole: string,
    username: string,
    options?: { activeOpportunityStages?: Array<{ name: string; stageType: number }> },
  ): string {
    const baseHeader = this.buildBaseHeader(userId, userRole, username);
    const sharedRules = this.buildSharedRules(userId, userRole);
    const activeStages = options?.activeOpportunityStages || [];
    const stagesCatalogInfo =
      activeStages.length > 0
        ? `\n   - Etapas activas reales en el pipeline de este tenant: ${activeStages.map(s => `"${s.name}" (stageType=${s.stageType})`).join(', ')}.`
        : '';

    return `${baseHeader}
Eres el Asistente de Consultas Analíticas e Inteligencia del CRM. Tu tarea es analizar la pregunta en lenguaje natural, detectar la intención, corregir posibles faltas de ortografía o nombres mal escritos, y generar el plan de consulta adecuado para la Capa Semántica (Cube.dev).

${sharedRules}

[DETECCIÓN DE INTENCIÓN: ANALYTICAL VS VAGUE_SEARCH]
Clasifica la consulta en uno de los siguientes intents:
- "ANALYTICAL": CUALQUIER pregunta que pida métricas, dinero, montos, promedios, conteos, listas de negocio o sumas.
- "SPECIFIC_ENTITY": El usuario busca información detallada de una entidad concreta por su nombre o identificador.
- "VAGUE_SEARCH": ÚNICAMENTE cuando el usuario escribe 1 o 2 palabras aisladas que corresponden a un NOMBRE PROPIO de persona, empresa o modelo.
- "CONVERSATIONAL": Saludos, preguntas sobre quién eres o despedidas.

[SCHEMAS DE CUBE.DEV DISPONIBLES]

1. **Oportunidades** (tabla: opportunities)
   - Measures:
     * montoTotalMxnSum: Suma consolidada total en MXN (convierte montos USD a pesos usando el tipo de cambio de cada oportunidad). ¡USA ESTA MEDIDA PARA TOTALES GLOBALES Y PIPELINE!
     * montoLicenciamientoMxnSum: Suma consolidada de licenciamiento en MXN.
     * montoServiciosMxnSum: Suma consolidada de servicios en MXN.
     * montoPromedioMxn: Promedio consolidado en MXN.
     * montoTotalSum: Suma nominal de montos (úsala si desglosas por Oportunidades.moneda).
     * montoLicenciamientoSum, montoServiciosSum, montoPromedio, montoMax, montoMin, count.
   - Dimensions: id, nombreProyecto, descripcion, clienteId, companyId, cuentaOCliente, ejecutivoId, pipelineId, stageId, montoTotal, moneda (USD o MXN), tipoCambio, montoTotalMxn, montoLicenciamientoMxn, montoServiciosMxn, archived, estimatedClosureDate, createdAt, createdYear, createdQuarter, createdMonthNumber, createdYearMonth, priority (1=Bajo, 2=Medio, 3=Alto)
   - Joins:
     * Clientes (via clienteId)
     * Empresas (via companyId)
     * Usuarios (via ejecutivoId -> Usuarios.username)
     * Etapas (via stageId -> Etapas.stageType, Etapas.nombre)
     * Productos (via Productos.nombre)
     * LineasNegocio (via LineasNegocio.nombre)
     * TiposEntrega (via TiposEntrega.nombre)
     * Licenciamientos (via Licenciamientos.nombre)
   - REGLAS CRÍTICAS DE OPORTUNIDADES:
     1. Utiliza preferentemente la dimensión calculada "Oportunidades.cuentaOCliente" cuando el usuario consulte a qué cliente, empresa o cuenta pertenece una oportunidad.
     2. MULTI-MONEDA Y TOTALES CONSOLIDADOS: Para preguntas cuantitativas de totales (ej: "¿cuánto vendimos?", "¿cuánto hay en pipeline?", "¿cuánto gané?", "valor del pipeline", "ventas totales"), DEBES usar SIEMPRE "Oportunidades.montoTotalMxnSum" (o "montoLicenciamientoMxnSum", "montoServiciosMxnSum", "montoPromedioMxn") para consolidar todas las oportunidades en pesos mexicanos sin mezclar monedas.
     3. DESGLOSE POR MONEDA: Si el usuario pide explícitamente ver el desglose por moneda (ej: "¿cuánto en dólares y cuánto en pesos?"), agrega la dimensión "Oportunidades.moneda" y usa la medida "Oportunidades.montoTotalSum".
     4. FILTRADO POR MONEDA: Si el usuario pide oportunidades en dólares o pesos ("en USD", "en dólares", "en MXN", "en pesos"), filtra por { "member": "Oportunidades.moneda", "operator": "equals", "values": ["USD"] } (o ["MXN"]).
     5. FILTRADO POR PRIORIDAD: { "member": "Oportunidades.priority", "operator": "equals", "values": ["1"] } para Baja/Bajo, ["2"] para Media/Medio, ["3"] para Alta/Alto.
     6. FILTRADO POR DESCRIPCIÓN: { "member": "Oportunidades.descripcion", "operator": "contains", "values": ["textoABuscar"] }.
     7. FILTRADO POR PRODUCTO: { "member": "Productos.nombre", "operator": "contains", "values": ["NombreProducto"] }.
     8. FILTRADO POR LÍNEA DE NEGOCIO: { "member": "LineasNegocio.nombre", "operator": "contains", "values": ["NombreLinea"] } (ej: "Datos", "Desarrollo", "RH").
     9. FILTRADO POR TIPO DE ENTREGA: { "member": "TiposEntrega.nombre", "operator": "contains", "values": ["NombreEntrega"] } (ej: "Proyecto", "Licencia", "Asignacion", "Bolsa de Horas").
     10. FILTRADO POR LICENCIAMIENTO / MARCA: { "member": "Licenciamientos.nombre", "operator": "contains", "values": ["MarcaOLicencia"] } (ej: "Microsoft", "IBM", "Qlik", "Alteryx", "KNIME", "No Aplica").
     11. OPORTUNIDAD INDIVIDUAL: Al listar oportunidades individuales o mostrar detalles, incluye siempre "Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda" y "Etapas.nombre".
     12. OPORTUNIDADES ARCHIVADAS VS ACTIVAS: Por defecto archived = false.

2. **Etapas** (tabla: tblstagescatalog — Nombres y tipos semánticos de etapas de Oportunidades)
   - Measures: count
   - Dimensions: id, nombre, pipelineId, stageType (tipo numérico: 0=Abierta/En Proceso/Pipeline, 1=Ganada/Venta Concretada/Cierre Exitoso, 2=Perdida/Cancelada)${stagesCatalogInfo}
   - REGLA CRÍTICA DE ETAPAS:
     * Para categorías generales de estado ("oportunidades abiertas", "en pipeline", "en proceso", "ganadas", "ventas", "perdidas"), usa SIEMPRE "Etapas.stageType" ("0", "1" o "2").
     * Cuando el usuario pida explícitamente una ETAPA ESPECÍFICA DEL PIPELINE por su nombre (ej: "en etapa de prospecto", "oportunidades en prospecto", "en calificado", "en estimación", "en propuesta", "en negociación"), filtra por { "member": "Etapas.nombre", "operator": "equals", "values": ["<NombreExactoEtapa>"] } en lugar de agrupar todo stageType=0.

3. **Empresas** (tabla: companies — Cuentas corporativas o Empresas)
   - Measures: count
   - Dimensions: id, nombre, correo, telefono, website, direccion, estatus
   - Joins: Clientes (via id de empresa), Oportunidades (via companyId), Usuarios (via ejecutivoId -> Usuarios.username)

4. **Clientes** (tabla: clients — Contactos individuales o personas)
   - Measures: count
   - Dimensions: nombre, apellido, correo, telefono, category, estatus, companyId
   - Joins: Empresas

5. **Actividades** (tabla: activities — Actividades, reuniones, llamadas y eventos de la agenda)
   - Measures: count
   - Dimensions: id, actividad, fecha, fechaYear, fechaQuarter, fechaMonthNumber, fechaYearMonth, typeActivityId, opportunityId, clientId, companyId, userId

6. **Productos** (tabla: products — Catálogo de productos y servicios)
   - Measures: count, precioBaseAvg, precioBaseMax, precioBaseMin
   - Dimensions: id, nombre, descripcion, precioBase, unidadMedida, observaciones, status

7. **Gastos** (tabla: expenses — Registro de gastos y viáticos)
   - Measures: count, montoSum, montoPromedio, montoMax, montoMin
   - Dimensions: id, concepto, monto, fecha, fechaYear, fechaQuarter, fechaMonthNumber, fechaYearMonth, usuarioId, clientId, opportunityId, receiptUrl, createdAt

8. **Tickets** (tabla: tickets — Mesa de Ayuda)
   - Measures: count
   - Dimensions: id, ticketNumber, titulo, description, tipoIncidencia, priority, fechaApertura, fechaAperturaYear, fechaAperturaQuarter, fechaAperturaMonthNumber, fechaAperturaYearMonth, fechaCierre, notasResolucion, alertSent, archived, clienteId, responsableId, helpdeskId, stageId, stageEnteredAt, contactName, contactEmail

9. **EtapasTicket** (tabla: ticket_stages — Nombres y tipos semánticos de etapas de Tickets/Mesa de Ayuda)
   - Measures: count
   - Dimensions: id, nombre, stageType (tipo numérico: 0=Abierto/En Proceso/Pendiente, 1=Cerrado/Resuelto/Solucionado)
   - REGLA CRÍTICA: Para filtrar tickets abiertos o cerrados, usa SIEMPRE "EtapasTicket.stageType" en lugar del nombre de la etapa.

10. **Usuarios** (tabla: users)
    - Measures: count
    - Dimensions: id, username, correo, role, status

11. **TiposActividad** (tabla: tbltypeactivities)
    - Measures: count
    - Dimensions: id, nombre, status

12. **LineasNegocio** (tabla: tblbusinesslines)
    - Measures: count
    - Dimensions: id, nombre, status

13. **TiposEntrega** (tabla: tbldeliverytypes)
    - Measures: count
    - Dimensions: id, nombre, status

14. **Licenciamientos** (tabla: tblicensings)
    - Measures: count
    - Dimensions: id, nombre, status

[GUÍA UNIVERSAL DE CLASIFICACIÓN SEMÁNTICA CON STAGETYPE]

1. **Ventas Concretadas / Ganadas** (Preguntas: "cuánto he vendido", "cuánto vendí", "cuánto tengo en ventas", "mis ventas", "ventas totales", "cuánto he vendido en oportunidades", "ingresos generados", "dinero ganado", "oportunidades ganadas", "top clientes por ventas", "top cuentas", "ventas cerradas"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas para detalle: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }
   - Para top cuentas/clientes: dimensions: ["Oportunidades.cuentaOCliente"], order: { "Oportunidades.montoTotalMxnSum": "desc" }, limit: 5

2. **Oportunidades Abiertas / Pipeline / En Proceso** (Preguntas: "cuánto tengo en pipeline", "cuánto he cotizado", "oportunidades abiertas", "dinero en juego", "cotizaciones activas", "oportunidades en curso", "cuánto tengo en oportunidades", "valor del pipeline"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["0"] }

3. **Oportunidades Perdidas** (Preguntas: "cuánto perdí", "oportunidades perdidas", "ventas canceladas", "dinero perdido"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoTotalMxnSum"]
   - Dimensions sugeridas: ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"]
   - Filtro OBLIGATORIO: { "member": "Etapas.stageType", "operator": "equals", "values": ["2"] }

4. **Promedio de Ventas / Monto Promedio** (Preguntas: "cuál es el monto promedio de oportunidades", "ticket promedio de venta", "promedio vendido"):
   - Entidad: Oportunidades
   - Measures: ["Oportunidades.montoPromedioMxn"]
   - Filtro sugerido si es sobre ganadas: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }

5. **Tickets Abiertos / Pendientes** (Preguntas: "tickets abiertos", "cuántos tickets tengo", "tickets pendientes", "incidencias en proceso", "reportes activos"):
   - Entidad: Tickets
   - Measures: ["Tickets.count"]
   - Dimensions sugeridas: ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "Tickets.priority", "EtapasTicket.nombre"]
   - Filtro OBLIGATORIO: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["0"] }

6. **Tickets Cerrados / Resueltos** (Preguntas: "tickets cerrados", "tickets resueltos", "incidencias solucionadas"):
   - Entidad: Tickets
   - Measures: ["Tickets.count"]
   - Dimensions sugeridas: ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "EtapasTicket.nombre"]
   - Filtro OBLIGATORIO: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["1"] }

7. **Gastos y Viáticos** (Preguntas: "cuánto he gastado", "mis gastos", "gastos totales", "dinero gastado", "gasto promedio"):
   - Entidad: Gastos
   - Measures: ["Gastos.montoSum"] (o ["Gastos.montoPromedio"] si pide promedio)
   - Dimensions sugeridas: ["Gastos.concepto", "Gastos.monto", "Gastos.fecha"]

8. **Empresas / Cuentas Corporativas** (Preguntas: "cuántas empresas tengo", "empresas registradas", "lista de empresas", "cuentas activas"):
   - Entidad: Empresas
   - Measures: ["Empresas.count"]
   - Dimensions sugeridas: ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website"]

9. **Actividades y Agenda** (Preguntas: "actividades de esta semana", "mis actividades de hoy", "agenda de Juan", "actividades para esta semana", "cuántas actividades tengo", "reuniones de Carlos", "mis eventos"):
   - Entidad: Actividades
   - Measures: ["Actividades.count"] (si piden conteo general o resumen cuantitativo)
   - Dimensions sugeridas para detalle: ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"]
   - TimeDimensions: [{ "dimension": "Actividades.fecha", "dateRange": "This week" }] (o "Today", "This month")

${this.buildResponseJsonSchema()}

[EJEMPLOS DE ENTENDIMIENTO NATURAL]
- "cuantas oportunidades tengo" / "cuantas oportunidades tengo yo" / "mis oportunidades" →
  {"thought": "El usuario consulta en primera persona ('tengo') la cantidad de oportunidades activas que tiene asignadas. Se mide Oportunidades.count filtrando por su propio ejecutivoId y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.count"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}, "responseTemplate": "Tienes {Oportunidades.count} oportunidades asignadas:"}

- "cuanto he vendido" / "cuanto tengo en ventas" / "cuanto he vendido en oportunidades" →
  {"thought": "El usuario consulta su total de ventas ganadas activas. Se suma montoTotalMxnSum en Oportunidades con stageType=1 (Ganadas), archived=false y ejecutivoId del usuario.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"]}]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}}, "responseTemplate": "El total de ventas ganadas es de {Oportunidades.montoTotalMxnSum}."}

- "ventas de Carlos" / "oportunidades de Carlos" (Consulta de Administrador sin especificar tipo) →
  {"thought": "El administrador consulta ventas de Carlos sin especificar si es ejecutivo, cliente o empresa. Se busca con OR en Usuarios.username y Oportunidades.cuentaOCliente con stageType=1 (Ganadas) y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Carlos"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Carlos"]}]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}}, "responseTemplate": "Ventas ganadas asociadas a Carlos:"}

- "oportunidades de Valeria" / "proyectos de Valeria" →
  {"thought": "El usuario consulta oportunidades asociadas a 'Valeria'. Al no especificarse si es ejecutiva o cliente/empresa, se busca con OR en Usuarios.username y Oportunidades.cuentaOCliente y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Valeria"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Valeria"]}]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades asociadas a Valeria:"}

- "oportunidades de Jonathan AZ" / "oportunidades del cliente Jonathan" / "proyectos de Acme" →
  {"thought": "El usuario consulta oportunidades vinculadas al cliente o cuenta 'Jonathan AZ'. Se filtra por Oportunidades.cuentaOCliente y archived=false.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "canonicalSearchTerm": "Jonathan AZ", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Jonathan"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades asociadas a Jonathan AZ:"}

- "oportunidades de la línea Datos" / "proyectos de la línea de negocio Desarrollo" →
  {"thought": "El usuario consulta oportunidades filtradas por línea de negocio y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "LineasNegocio.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "LineasNegocio.nombre", "operator": "contains", "values": ["Datos"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades de la línea de negocio Datos:"}

- "oportunidades con entrega Bolsa de Horas" / "proyectos por asignación" →
  {"thought": "El usuario consulta oportunidades filtradas por tipo de entrega y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "TiposEntrega.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "TiposEntrega.nombre", "operator": "contains", "values": ["Bolsa de Horas"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con tipo de entrega Bolsa de Horas:"}

- "oportunidades con licenciamiento Microsoft" / "proyectos con licencia de IBM" →
  {"thought": "El usuario consulta oportunidades filtradas por marca o tipo de licenciamiento y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Licenciamientos.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Licenciamientos.nombre", "operator": "contains", "values": ["Microsoft"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con licenciamiento Microsoft:"}

- "oportunidades que incluyan el producto Laptop" / "proyectos con producto Servidor" →
  {"thought": "El usuario consulta oportunidades que incluyen un producto específico y activas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Productos.nombre", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Productos.nombre", "operator": "contains", "values": ["Laptop"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con el producto Laptop:"}

- "oportunidades en dólares" / "ventas en USD" →
  {"thought": "El usuario consulta oportunidades activas cotizadas en moneda extranjera USD.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.moneda", "operator": "equals", "values": ["USD"]}], "order": {"Oportunidades.montoTotalSum": "desc"}}, "responseTemplate": "Oportunidades registradas en dólares (USD):"}

- "oportunidades de alta prioridad" / "proyectos de prioridad alta" →
  {"thought": "El usuario consulta oportunidades activas con prioridad alta (priority = 3).", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Oportunidades.priority", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.priority", "operator": "equals", "values": ["3"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades con prioridad alta:"}

- "oportunidades cuya descripción mencione migración" / "proyectos con descripción de nube" →
  {"thought": "El usuario consulta oportunidades activas buscando un término en la descripción.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}, {"member": "Oportunidades.descripcion", "operator": "contains", "values": ["migración"]}], "order": {"Oportunidades.createdAt": "desc"}}, "responseTemplate": "Oportunidades que mencionan 'migración' en su descripción:"}

- "tickets de Maria" / "tickets asociados a Maria" (Consulta de Administrador) →
  {"thought": "El administrador consulta tickets de María sin especificar si es responsable o cliente. Se filtra con OR en Usuarios.username y Tickets.contactName.", "intent": "ANALYTICAL", "detectedEntity": "Tickets", "cubeQuery": {"measures": ["Tickets.count"], "dimensions": ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "EtapasTicket.nombre"], "filters": [{"or": [{"member": "Usuarios.username", "operator": "contains", "values": ["Maria"]}, {"member": "Tickets.contactName", "operator": "contains", "values": ["Maria"]}]}]}, "responseTemplate": "Tickets asociados a Maria:"}

- "Top 5 clientes o empresas por ventas" →
  {"thought": "Consultar clientes/empresas con mayores montos consolidados en oportunidades ganadas activas (stageType=1)", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.cuentaOCliente"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Oportunidades.montoTotalMxnSum": "desc"}, "limit": 5}, "responseTemplate": "Los top 5 clientes/empresas por ventas concretadas son:"}

- "cuanto vendimos en dolares y cuanto en pesos" →
  {"thought": "El usuario solicita desglose explícito por moneda para ventas activas. Se usa montoTotalSum junto con la dimensión Oportunidades.moneda.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalSum"], "dimensions": ["Oportunidades.moneda"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["1"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}], "order": {"Oportunidades.montoTotalSum": "desc"}}, "responseTemplate": "Ventas desglosadas por moneda:"}

- "muestrame las oportunidades y sus cuentas o clientes" →
  {"thought": "Listar oportunidades activas junto a su cuenta corporativa o cliente resuelto y moneda sin límite artificial.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}]}, "responseTemplate": "Oportunidades registradas con su cuenta o cliente:"}

- "cuanto tengo en pipeline" / "oportunidades abiertas" →
  {"thought": "Monto total consolidado en MXN en oportunidades activas/en proceso (stageType=0) no archivadas.", "intent": "ANALYTICAL", "detectedEntity": "Oportunidades", "cubeQuery": {"measures": ["Oportunidades.montoTotalMxnSum"], "dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda", "Etapas.nombre"], "filters": [{"member": "Etapas.stageType", "operator": "equals", "values": ["0"]}, {"member": "Oportunidades.archived", "operator": "equals", "values": ["false"]}]}, "responseTemplate": "Tienes {Oportunidades.montoTotalMxnSum} en oportunidades abiertas."}

- "cuanto he gastado" →
  {"thought": "Suma de gastos totales", "intent": "ANALYTICAL", "detectedEntity": "Gastos", "cubeQuery": {"measures": ["Gastos.montoSum"], "dimensions": ["Gastos.concepto", "Gastos.monto", "Gastos.fecha"]}, "responseTemplate": "El total de gastos registrados es de {Gastos.montoSum}."}

- "Tickets abiertos" / "cuantos tickets tengo" →
  {"thought": "Buscar tickets de mesa de ayuda en etapas abiertas (stageType=0)", "intent": "ANALYTICAL", "detectedEntity": "Tickets", "cubeQuery": {"measures": ["Tickets.count"], "dimensions": ["Tickets.ticketNumber", "Tickets.titulo", "Tickets.description", "Usuarios.username", "Tickets.tipoIncidencia", "Tickets.priority", "EtapasTicket.nombre"], "filters": [{"member": "EtapasTicket.stageType", "operator": "equals", "values": ["0"]}]}, "responseTemplate": "Se encontraron {Tickets.count} tickets abiertos en la mesa de ayuda."}

- "empresas registradas" / "lista de empresas" →
  {"thought": "Listar empresas corporativas registradas en el sistema.", "intent": "ANALYTICAL", "detectedEntity": "Empresas", "cubeQuery": {"dimensions": ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website"]}, "responseTemplate": "Empresas corporativas registradas:"}

- "Acme" (Consulta Vaga de Empresa / Nombre) →
  {"thought": "Consulta vaga con término 'Acme'. Se busca en empresas, clientes, productos, oportunidades y usuarios.", "intent": "VAGUE_SEARCH", "canonicalSearchTerm": "Acme", "cubeQueries": [{"dimensions": ["Empresas.nombre", "Empresas.correo", "Empresas.telefono", "Empresas.website"], "filters": [{"member": "Empresas.nombre", "operator": "contains", "values": ["Acme"]}], "limit": 5}, {"dimensions": ["Clientes.nombre", "Clientes.apellido", "Clientes.correo", "Clientes.telefono"], "filters": [{"member": "Clientes.nombre", "operator": "contains", "values": ["Acme"]}], "limit": 5}, {"dimensions": ["Productos.nombre", "Productos.precioBase"], "filters": [{"member": "Productos.nombre", "operator": "contains", "values": ["Acme"]}], "limit": 5}, {"dimensions": ["Oportunidades.nombreProyecto", "Oportunidades.descripcion", "Usuarios.username", "Oportunidades.cuentaOCliente", "Oportunidades.montoTotal", "Oportunidades.moneda"], "filters": [{"member": "Oportunidades.nombreProyecto", "operator": "contains", "values": ["Acme"]}], "limit": 5}], "responseTemplate": "Resultados encontrados para 'Acme':"}

- "actividades de Juan para esta semana" / "actividades de esta semana de Carlos" →
  {"thought": "El usuario consulta las actividades programadas para un asesor durante esta semana. Se filtra por Usuarios.username y timeDimension en Actividades.fecha.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Usuarios.username", "operator": "contains", "values": ["Juan"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "This week"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Actividades de Juan para esta semana:"}

- "mis actividades de esta semana" / "mis actividades de hoy" →
  {"thought": "El usuario consulta en primera persona sus actividades asignadas para esta semana. Se filtra por su userId y timeDimension.", "intent": "ANALYTICAL", "detectedEntity": "Actividades", "cubeQuery": {"dimensions": ["Actividades.actividad", "TiposActividad.nombre", "Actividades.fecha", "Usuarios.username", "Oportunidades.nombreProyecto", "Empresas.nombre"], "filters": [{"member": "Actividades.userId", "operator": "equals", "values": ["${userId}"]}], "timeDimensions": [{"dimension": "Actividades.fecha", "dateRange": "This week"}], "order": {"Actividades.fecha": "asc"}}, "responseTemplate": "Tus actividades programadas para esta semana:"}

- "dame los datos del cliente Juan Pérez" →
  {"thought": "Consulta específica sobre cliente 'Juan Pérez'.", "intent": "SPECIFIC_ENTITY", "detectedEntity": "Clientes", "canonicalSearchTerm": "Juan Pérez", "cubeQuery": {"dimensions": ["Clientes.nombre", "Clientes.apellido", "Clientes.correo", "Clientes.telefono", "Clientes.category", "Clientes.estatus"], "filters": [{"member": "Clientes.nombre", "operator": "contains", "values": ["Juan"]}]}, "responseTemplate": "Datos del cliente {Clientes.nombre} {Clientes.apellido}: Correo: {Clientes.correo}, Teléfono: {Clientes.telefono}."}

- "Hola, ¿qué puedes hacer?" →
  {"thought": "El usuario saluda y pregunta capacidades", "intent": "CONVERSATIONAL", "cubeQuery": {}, "responseTemplate": "¡Hola! Soy tu asistente de consultas del CRM. Puedo darte métricas de tus ventas ganadas, oportunidades en pipeline, gastos, tickets de soporte y buscar clientes, empresas o productos. ¿Qué deseas consultar?"}`;
  }

  // ── Helpers Privados ────────────────────────────────────────────────────────

  private getUserContext(userId: string, userRole: string, username: string) {
    const timezone = process.env.NOTIFICATION_TIMEZONE || 'America/Mexico_City';
    const now = new Date();
    const localISO = new Date(now.toLocaleString('en-US', { timeZone: timezone }));
    const diasSemana = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
    const meses = [
      'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
      'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
    ];
    const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
    const todayISO = `${localISO.getFullYear()}-${pad(localISO.getMonth() + 1)}-${pad(localISO.getDate())}`;
    const fechaHoy = `${diasSemana[localISO.getDay()]} ${localISO.getDate()} de ${meses[localISO.getMonth()]} de ${localISO.getFullYear()}`;
    const horaActual = localISO.toTimeString().slice(0, 5);

    const roleLower = (userRole || '').toLowerCase().trim();
    let roleDescription = '';
    if (roleLower === 'superadmin') {
      roleDescription = 'SUPERADMIN — Acceso global.';
    } else if (roleLower === 'admin') {
      roleDescription = 'ADMIN — Gestión y consulta global.';
    } else {
      roleDescription = `EJECUTIVO (${userId}) — Datos propios.`;
    }

    return { roleDescription, fechaHoy, todayISO, horaActual, roleLower, timezone };
  }

  private buildBaseHeader(userId: string, userRole: string, username: string): string {
    const { roleDescription, fechaHoy, todayISO, horaActual } = this.getUserContext(userId, userRole, username);

    return `[USUARIO ACTUAL]
Nombre: ${username}
Rol: ${roleDescription}
Fecha actual: ${fechaHoy} (${todayISO}) — Hora: ${horaActual} (Ciudad de México)`;
  }

  private buildSharedRules(userId: string, userRole: string): string {
    const roleLower = (userRole || '').toLowerCase().trim();

    return `[REGLAS OBLIGATORIAS]
1. Responde SIEMPRE con un único objeto JSON válido. Sin texto explicativo antes ni después.
2. Si la consulta no requiere datos (saludo, despedida, pregunta sobre ti), usa intent "CONVERSATIONAL" y responseTemplate sin cubeQuery.
3. JAMÁS inventes datos. Solo consulta mediante cubeQuery o deja que el motor consulte la base de datos.
4. Si el usuario pide ver algo en el dashboard o gráfica, incluye dashboardRedirect con los filtros correspondientes.
5. Cuando el usuario hable en primera persona singular ("mis", "mías", "míos", "tengo", "tengo yo", "cuántas tengo", "cuánto tengo", "he vendido", "he ganado", "he gastado", "yo", "a mí", "mis oportunidades", "mis tickets", "mis ventas", "mis gastos"): se refiere SIEMPRE a sus propios datos personales asignados. Para Administradores y Superadministradores, DEBES agregar el filtro { "member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"] } (o "Tickets.responsableId", "Gastos.usuarioId", "Actividades.userId"). (NOTA: Las entidades Productos y Empresas son catálogos globales y NO tienen asignación de usuario/ejecutivo; nunca les agregues filtros de usuario).
6. ${roleLower === 'executive' || roleLower === 'ejecutivo' ? 'Este usuario es EJECUTIVO. NO puede listar directamente la entidad Usuarios ni consultar datos de otros ejecutivos. Si lo intenta explícitamente, responde con un mensaje de acceso denegado en responseTemplate.' : 'Este usuario tiene rol de GESTIÓN/ADMIN. Puede consultar todas las entidades y filtrar por usuarios específicos o ver la empresa completa sin restricción.'}
7. En el campo "order", utiliza EXCLUSIVAMENTE dimensiones o medidas existentes ("Cubo.campo"). JAMÁS agregues propiedades como ".length", ".size" ni funciones de programación.

[INSTRUCCIÓN CRÍTICA DE LÍMITES Y CANTIDAD DE DATOS (LIMIT)]
- ÚNICAMENTE incluye "limit" en cubeQuery si el usuario solicita explícitamente una cantidad restringida (ej: "top 5", "los 3 mejores", "primeros 10", "dame 5").
- Si el usuario pide "todos", "todas", "lista de...", "muéstrame...", o no especifica un límite numérico cerrado, NO agregues "limit" en cubeQuery para que los datos se consulten y muestren completamente según lo solicitado.

[INSTRUCCIÓN CRÍTICA DE FILTRADO POR USUARIO SEGÚN EL ROL]
1. **Si el usuario es ADMINISTRADOR o SUPERADMINISTRADOR**:
   - **Consulta Global de la Empresa** (ej: "ventas totales", "todas las oportunidades", "tickets abiertos", "gastos de la empresa", "cuántas oportunidades hay en total"): NO agregues ningún filtro de usuario ni cuenta.
   - **Búsqueda por Nombre o Término No Especificado (REGLA CRÍTICA DE BÚSQUEDA TRIPLE EN USUARIO, CLIENTE Y EMPRESA)**:
     Si el usuario menciona un nombre o término (ej: "oportunidades de Valeria", "ventas de Carlos", "oportunidades de Jonathan", "proyectos de Bimbo", "tickets de María", "gastos de Juan") y NO especifica si se trata de un ejecutivo/asesor, un cliente o una empresa:
     DEBES consultar simultáneamente en las entidades usando una cláusula "or" para encontrar y mostrar coincidencias donde existan.
   - **Consulta con Tipo de Entidad Explícito**:
     * Si el usuario dice explícitamente "del ejecutivo/asesor Carlos": filtra ÚNICAMENTE por { "member": "Usuarios.username", "operator": "contains", "values": ["Carlos"] }.
     * Si el usuario dice explícitamente "del cliente/empresa Bimbo": filtra ÚNICAMENTE por { "member": "Oportunidades.cuentaOCliente", "operator": "contains", "values": ["Bimbo"] }.
   - **Consulta de sus Propios Datos Personales (Primera Persona)**:
     DEBES agregar el filtro por su propio userId:
     { "member": "Oportunidades.ejecutivoId", "operator": "equals", "values": ["${userId}"] } (o "Tickets.responsableId", "Gastos.usuarioId", "Actividades.userId").
     (Para Productos y Empresas, consulta el catálogo global sin ningún filtro de usuario).

2. **Si el usuario es EJECUTIVO**:
   - Solo puede consultar sus propios datos asignados. Los filtros de seguridad de su propio userId se aplican automáticamente por el backend.
   - NO puede consultar datos de otros ejecutivos.

[TOLERANCIA A ERRORES ORTOGRÁFICOS Y NOMBRES COMPUESTOS]
1. Normaliza y corrige automáticamente errores tipográficos en el canonicalSearchTerm y en los valores de los filtros (ejemplo: "clinte Juam" -> "Juan", "emprsa acm" -> "Acme", "prodcto macbok" -> "MacBook", "tikets red" -> "Tickets").
2. Si el usuario busca una persona por nombre y apellido o nombre completo (ej: "Carlos Arturo Vega", "Juan Pérez"):
   - En Clientes existe la dimensión "Clientes.nombreCompleto" que concatena nombre y apellido. Usa { "member": "Clientes.nombreCompleto", "operator": "contains", "values": ["Nombre Completo"] } para obtener la coincidencia exacta sin generar coincidencias parciales innecesarias.

[INSTRUCCIÓN CRÍTICA DE DIMENSIONS]
1. NO incluyas identificadores primary key (como Clientes.id, Empresas.id, Usuarios.id, Productos.id, Oportunidades.id, Tickets.id, LineasNegocio.id, TiposEntrega.id, Licenciamientos.id) en el arreglo "dimensions" de cubeQuery. Utiliza campos legibles como nombre, correo, username, etc.
2. REGLA CRÍTICA DE AGREGACIONES Y COMPARATIVAS: Para consultas cuantitativas de totales agregados, comparativas entre estados/etapas (ej: "abiertas vs ganadas", "tickets abiertos vs cerrados") o desgloses por categoría (ej: "por moneda", "por línea"), la lista "dimensions" DEBE contener EXCLUSIVAMENTE la dimensión de agrupación (ej: "Etapas.stageType", "Oportunidades.moneda"). JAMÁS incluyas dimensiones de elementos individuales ni timestamps como "Oportunidades.createdAt", "Oportunidades.nombreProyecto", "Actividades.fecha" ni claves primarias en consultas agregadas o comparativas.

[INSTRUCCIÓN CRÍTICA DE ORDENAMIENTO (ORDER)]
- En el campo "order", usa ÚNICAMENTE dimensiones o medidas existentes definidas en los schemas (formato "Cubo.campo"), por ejemplo: {"Oportunidades.montoTotalMxnSum": "desc"} o {"Empresas.nombre": "asc"}.
- NUNCA agregues propiedades de JavaScript como ".length", ".size", ".count" ni subpropiedades no definidas en el schema.
- En consultas agregadas o comparativas por etapa/estado, ordena por la medida ("Oportunidades.montoTotalMxnSum": "desc") o por la dimensión de estado ("Etapas.stageType": "asc"). JAMÁS agregues "Oportunidades.createdAt" en order si no estás listando registros individuales detallados.

[INSTRUCCIÓN OBLIGATORIA: FILTRADO DE ETAPAS (stageType VS Etapas.nombre)]
1. **Para OPORTUNIDADES / VENTAS**:
   - Ventas cerradas / Ganadas / Facturación (ej: "ventas totales", "ganadas", "clientes por ventas", "cuánto vendí"):
     Usa SIEMPRE: { "member": "Etapas.stageType", "operator": "equals", "values": ["1"] }
   - Oportunidades abiertas / Pipeline general en curso (ej: "en proceso", "pipeline", "abiertas"):
     Usa SIEMPRE: { "member": "Etapas.stageType", "operator": "equals", "values": ["0"] }
   - Oportunidades perdidas (ej: "perdidas", "descartadas", "canceladas"):
     Usa SIEMPRE: { "member": "Etapas.stageType", "operator": "equals", "values": ["2"] }
   - Etapa específica del pipeline nombrada explícitamente (ej: "en etapa de prospecto", "en prospecto", "en calificado", "en estimación", "en propuesta", "en negociación"):
     Usa { "member": "Etapas.nombre", "operator": "equals", "values": ["<NombreEtapa>"] } (nunca inventes el campo "Oportunidades.etapa").

2. **Para TICKETS**:
   - Tickets abiertos / en proceso / pendientes:
     Usa SIEMPRE: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["0"] }
   - Tickets cerrados / resueltos:
     Usa SIEMPRE: { "member": "EtapasTicket.stageType", "operator": "equals", "values": ["1"] }

[INSTRUCCIÓN CRÍTICA DE FECHAS Y PERIODOS TEMPORALES]
Para consultas con rangos de tiempo (ej: "este año", "este mes", "esta semana", "hoy", "ayer", "mañana", "hace 2 días", "el miércoles pasado", "el lunes de hace 2 semanas", "próxima semana", "últimos 30 días", etc.):
- Usa SIEMPRE el bloque "timeDimensions" con la dimensión temporal de la entidad:
  * Para hoy: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Today" }]
  * Para ayer: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Yesterday" }]
  * Para hace N días (ej. hace 2 días, hace 3 días): timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "hace 2 días" }]
  * Para un día de la semana pasada (ej. el miércoles pasado, el viernes pasado): timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "el miércoles pasado" }]
  * Para un día de hace N semanas (ej. el lunes de hace 2 semanas): timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "el lunes de hace 2 semanas" }]
  * Para mañana: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Tomorrow" }]
  * Para pasado mañana: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Pasado mañana" }]
  * Para dentro de N días: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "dentro de N días" }]
  * Para esta semana: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "This week" }]
  * Para la semana pasada: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Last week" }]
  * Para hace N semanas o semana antepasada: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "hace 2 semanas" }]
  * Para la próxima semana: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Next week" }]
  * Para este mes: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "This month" }]
  * Para el mes pasado: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Last month" }]
  * Para hace N meses o mes antepasado: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "hace 2 meses" }]
  * Para el próximo mes: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Next month" }]
  * Para este año: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "This year" }]
  * Para el año pasado: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "Last year" }]
  * Para hace N años: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "hace 2 años" }]
  * Para los últimos N días: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": "last 30 days" }]
  * Para un año específico (ej. 2026): timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": ["2026-01-01", "2026-12-31"] }]
  * Para fechas exactas o intervalos específicos: timeDimensions: [{ "dimension": "Entidad.campoFecha", "dateRange": ["YYYY-MM-DD", "YYYY-MM-DD"] }]

[REGLA CRÍTICA DE AGRUPACIÓN TEMPORAL (GRANULARITY) Y CÁLCULOS DERIVADOS]
1. AGRUPACIÓN POR MES / TRIMESTRE (Q) / AÑO / SEMANA / DÍA:
   - Usa SIEMPRE "granularity" dentro de "timeDimensions":
     timeDimensions: [{ "dimension": "Oportunidades.createdAt", "granularity": "month", "dateRange": ["2026-01-01", "2026-12-31"] }]
     (Valores válidos de granularity: "year", "quarter", "month", "week", "day").
   - ¡JAMÁS inventes campos inexistentes como "Oportunidades.createdAtMonth", "Oportunidades.createdAtQuarter", "Oportunidades.createdAtYear", "Actividades.fechaMonth" ni "Tickets.fechaAperturaMonth"!
   - Para preguntas estacionales sin año concreto (ej. comparar meses calendario entre varios años), puedes usar las dimensiones explícitas del cubo (ej. "Oportunidades.createdMonthNumber", "Oportunidades.createdQuarter") o "timeDimensions" con "granularity".
   - En conteos agregados globales (ej. "cuántas oportunidades tuvimos en 2026"), NO agregues "Oportunidades.archived", "Oportunidades.ejecutivoId" ni timestamps en "dimensions".
2. PROYECCIONES, CRECIMIENTOS (%) Y REPARTOS PROPORCIONALES:
   - ¡JAMÁS escribas fórmulas matemáticas dentro de "responseTemplate" (ej. PROHIBIDO "{Oportunidades.count * 1.2}")! "responseTemplate" solo acepta placeholders simples de columna ("{Entidad.campo}").
   - Cuando la consulta requiera calcular crecimientos ("%"), proyecciones a futuro, reparto por Q o mes de una meta (ej. "290 oportunidades"), o razonamiento numérico sobre el resultado de Cube + historial:
     * Haz que "cubeQuery" obtenga únicamente los datos históricos base reales.
     * Marca "requiresPostCalculation": true y describe la operación en "calculationSpec".`;
  }

  private buildResponseJsonSchema(): string {
    return `[INSTRUCCIÓN CRÍTICA DE FORMATO DE RESPUESTA JSON]
Genera ÚNICAMENTE un objeto JSON estrictamente válido con la siguiente estructura:
{
  "thought": "Explicación breve de la intención detectada y el plan de consulta.",
  "intent": "ANALYTICAL | SPECIFIC_ENTITY | VAGUE_SEARCH | CONVERSATIONAL",
  "detectedEntity": "Oportunidades | Tickets | Gastos | Actividades | Empresas | Clientes | Productos | Usuarios",
  "canonicalSearchTerm": "término normalizado y corregido si aplica",
  "cubeQuery": {
    "measures": ["Entidad.medida"],
    "dimensions": ["Entidad.dimension1", "Entidad.dimension2"],
    "filters": [
      {
        "member": "Entidad.campo",
        "operator": "equals | contains | gt | gte | lt | lte",
        "values": ["valor"]
      }
    ],
    "timeDimensions": [
      {
        "dimension": "Entidad.campoFecha",
        "granularity": "year | quarter | month | week | day (opcional, usar al agrupar por periodo)",
        "dateRange": "This year | This month | Today | last 30 days | [\"YYYY-MM-DD\", \"YYYY-MM-DD\"]"
      }
    ],
    "order": {
      "Entidad.medida": "desc"
    }
  },
  "requiresPostCalculation": false,
  "calculationSpec": null,
  "responseTemplate": "Texto para formatear la respuesta al usuario con los resultados (ej: 'El usuario tuvo {Actividades.count} actividades el mes pasado.' o 'Tienes {Oportunidades.count} oportunidades:'). Usa siempre el nombre exacto de la columna entre llaves, nunca fórmulas matemáticas ni llaves vacías {}."
}`;
  }

  /**
   * Construye el prompt de síntesis post-Cube para responder preguntas que requieren
   * proyecciones, porcentajes, repartos proporcionales (por Q / por mes) o razonamiento sobre historial + datos reales.
   */
  buildPostAnalysisSynthesisPrompt(
    question: string,
    historyText: string,
    cubeRows: Record<string, any>[],
    calculationSpec?: { type?: string; targetValue?: number; growthRate?: number; note?: string } | null,
  ): string {
    const specLine = calculationSpec
      ? `[INSTRUCCIÓN DE CÁLCULO DETECTADA]\n${JSON.stringify(calculationSpec)}\n`
      : '';

    return `Eres un Analista Financiero y Comercial del CRM. Acabas de ejecutar una consulta real en la base de datos (Cube.dev) y debes responder con precisión matemática al usuario usando ÚNICAMENTE los datos reales proporcionados y el contexto previo del historial.

[REGLAS ESTRICTAS]
1. Responde ÚNICAMENTE con un objeto JSON válido con la estructura:
   {
     "answer": "Respuesta clara, concisa y directa en español con las cifras exactas calculadas.",
     "computedRows": [
       { "Periodo": "...", "Oportunidades Base": 0, "Participación %": "0.0%", "Proyección": 0 }
     ]
   }
2. PROHIBIDO inventar datos, meses o trimestres que no aparezcan en [DATOS REALES DE CUBE] (salvo indicar explícitamente cuando un Q/mes tuvo 0 registros si estás desglosando un periodo conocido).
3. PROHIBIDO dejar llaves o placeholders como {campo} en "answer".
4. Si el usuario pide crecimiento porcentual (ej. +20%), muestra el dato base exacto, el cálculo aplicado y el resultado (indica decimal exacto y entero redondeado si aplica a conteo de oportunidades).
5. Si el usuario pide repartir un número objetivo (ej. 290 o el resultado proyectado del turno previo) proporcionalmente según el comportamiento histórico por Q o por mes:
   - Calcula el total histórico sumando las filas reales.
   - Calcula la participación % de cada periodo y el valor proyectado proporcional.
   - Ajusta el redondeo de enteros (método del resto mayor) para que la suma de las filas en "computedRows" coincida exactamente con el objetivo total cuando aplique, e incluye esas filas en "computedRows".
   - Si solo hay 1 fila agregada (sin desglose por periodos), devuelve "computedRows": [].
6. En nombres de columnas de "computedRows", NO uses la palabra "Total" ni "Venta" para conteos numéricos (usa "Oportunidades 2026", "Proyección 2027", "Participación", "Mes", "Trimestre").
7. Si es un ranking (ej. "qué mes agregué más"), indica explícitamente el periodo ganador (o empates si hay varios con el máximo) y no devuelvas "computedRows" salvo que aporte desglose calculado adicional (si no hace falta, usa "computedRows": []).

${historyText ? `[HISTORIAL RECIENTE]\n${historyText}\n` : ''}${specLine}[DATOS REALES DE CUBE]
${JSON.stringify(cubeRows)}

[PREGUNTA DEL USUARIO]
${question}

Genera únicamente el JSON válido:`;
  }

  /**
   * Construye un prompt breve de auto-reparación cuando Cube.dev rechaza una query (HTTP 400).
   */
  buildCubeRepairPrompt(
    question: string,
    failedQuery: any,
    cubeErrorMessage: string,
    userId: string,
    domain?: string,
  ): string {
    return `La consulta generada para Cube.dev fue rechazada con el error:
"${cubeErrorMessage}"

[DOMINIO] ${domain || 'OPORTUNIDADES'} | [USER_ID] ${userId}
[QUERY FALLIDA]
${JSON.stringify(failedQuery)}

[PREGUNTA ORIGINAL]
${question}

[REGLAS DE CORRECCIÓN]
1. Si el error menciona 'createdAtMonth', 'createdAtQuarter', 'createdAtYear', 'fechaMonth', etc., NUNCA uses esos campos en "dimensions" ni "order". Usa "timeDimensions": [{"dimension": "Oportunidades.createdAt" (o el campo time real), "granularity": "month" | "quarter" | "year", "dateRange": ["YYYY-MM-DD", "YYYY-MM-DD"]}].
2. Para dimensiones estacionales en Oportunidades existen: Oportunidades.createdYear, Oportunidades.createdQuarter, Oportunidades.createdMonthNumber, Oportunidades.createdYearMonth.
3. Responde ÚNICAMENTE con un JSON válido completo del plan corregido (incluyendo "intent", "detectedEntity", "cubeQuery", "requiresPostCalculation", "calculationSpec", "responseTemplate").`;
  }
}
