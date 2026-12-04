import { WebchatResponseFormatterService } from './webchat-response-formatter.service';
import { WebchatPromptBuilderService } from './webchat-prompt-builder.service';
import { WebchatSecurityService } from './webchat-security.service';
import { WebchatEntityMatcherService } from './webchat-entity-matcher.service';
import { WebchatCubeExecutorService } from './webchat-cube-executor.service';
import { WebchatQueryPlannerService } from './webchat-query-planner.service';
import { WebchatService } from '../webchat.service';
import { CubeAnnotation, CubeQueryPlan } from '../interfaces/webchat.interfaces';

describe('Webchat Semantic Layer Updates & Formatter Suite', () => {
  describe('WebchatResponseFormatterService - Currency & Formatting', () => {
    let formatterService: WebchatResponseFormatterService;
    const mockAiAgentService: any = {
      invokeLanguageModel: jest.fn(),
    };
    const mockStageRepo: any = {
      findOne: jest.fn(),
    };
    const mockTicketStageRepo: any = {
      findOne: jest.fn(),
    };

    beforeEach(() => {
      formatterService = new WebchatResponseFormatterService(
        mockAiAgentService,
        mockStageRepo,
        mockTicketStageRepo,
      );
    });

    it('should detect currency fields using Cube.dev annotation metadata', () => {
      const annotation: CubeAnnotation = {
        measures: {
          'Oportunidades.montoTotalSum': {
            format: 'currency',
            type: 'number',
          },
          'Oportunidades.montoTotalMxnSum': {
            format: 'currency',
            type: 'number',
          },
          'Gastos.montoPromedio': {
            format: 'currency',
            type: 'number',
          },
          'Tickets.count': {
            type: 'number',
          },
        },
        dimensions: {
          'Productos.precioBase': {
            format: 'currency',
            type: 'number',
          },
          'Empresas.nombre': {
            type: 'string',
          },
        },
      };

      expect(formatterService.isCurrencyField('Oportunidades.montoTotalSum', annotation)).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoTotalMxnSum', annotation)).toBe(true);
      expect(formatterService.isCurrencyField('Gastos.montoPromedio', annotation)).toBe(true);
      expect(formatterService.isCurrencyField('Productos.precioBase', annotation)).toBe(true);
      expect(formatterService.isCurrencyField('Tickets.count', annotation)).toBe(false);
      expect(formatterService.isCurrencyField('Empresas.nombre', annotation)).toBe(false);
    });

    it('should detect currency fields via fallback heuristics when annotation is absent', () => {
      expect(formatterService.isCurrencyField('montoTotalSum')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoTotalMxnSum')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoLicenciamientoMxnSum')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoServiciosMxnSum')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoPromedioMxn')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoPromedio')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoMax')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoMin')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoLicenciamientoSum')).toBe(true);
      expect(formatterService.isCurrencyField('Oportunidades.montoServiciosSum')).toBe(true);
      expect(formatterService.isCurrencyField('Productos.precioBaseAvg')).toBe(true);
      expect(formatterService.isCurrencyField('Gastos.montoSum')).toBe(true);
      expect(formatterService.isCurrencyField('monto')).toBe(true);
      expect(formatterService.isCurrencyField('precioBase')).toBe(true);

      // Non-monetary fields
      expect(formatterService.isCurrencyField('Tickets.count')).toBe(false);
      expect(formatterService.isCurrencyField('Oportunidades.count')).toBe(false);
      expect(formatterService.isCurrencyField('Clientes.nombre')).toBe(false);
      expect(formatterService.isCurrencyField('Tickets.ticketNumber')).toBe(false);
      expect(formatterService.isCurrencyField('Oportunidades.createdAt')).toBe(false);
      expect(formatterService.isCurrencyField('Etapas.stageType')).toBe(false);
      expect(formatterService.isCurrencyField('Gastos.concepto')).toBe(false);
      expect(formatterService.isCurrencyField('Gastos.fecha')).toBe(false);
      expect(formatterService.isCurrencyField('Gastos.receiptUrl')).toBe(false);
      expect(
        formatterService.isCurrencyField('Gastos.concepto', {
          dimensions: { 'Gastos.concepto': { type: 'string' } },
        }),
      ).toBe(false);
      expect(formatterService.isCurrencyField('Gastos.monto')).toBe(true);
    });

    it('should format numbers correctly as Mexican Pesos (MXN) and US Dollars (USD)', () => {
      const formattedMxn = formatterService.formatCurrency(125000, 'MXN');
      expect(formattedMxn).toMatch(/\$125,000(\.00)?/);
      expect(formattedMxn).toContain('MXN');

      const formattedUsd = formatterService.formatCurrency(100, 'USD');
      expect(formattedUsd).toMatch(/\$100(\.00)?/);
      expect(formattedUsd).toContain('USD');

      const formattedDecimalUsd = formatterService.formatCurrency(1500.5, 'USD');
      expect(formattedDecimalUsd).toMatch(/\$1,500\.50/);
      expect(formattedDecimalUsd).toContain('USD');

      const formattedZero = formatterService.formatCurrency(0, 'USD');
      expect(formattedZero).toMatch(/\$0\.00/);
      expect(formattedZero).toContain('USD');

      const formattedNull = formatterService.formatCurrency(null, 'MXN');
      expect(formattedNull).toBe('$0.00 MXN');
    });

    it('should interpolate nominal USD opportunity in simpleFormat with responseTemplate', () => {
      const data = [
        {
          'Oportunidades.nombreProyecto': 'Comentario prueba',
          'Oportunidades.montoTotal': 100,
          'Oportunidades.moneda': 'USD',
        },
      ];
      const template = 'La oportunidad {Oportunidades.nombreProyecto} tiene un valor de {Oportunidades.montoTotal}.';
      const result = formatterService.simpleFormat(data, template);

      expect(result).toMatch(/La oportunidad Comentario prueba tiene un valor de \$100(\.00)? USD\./);
    });

    it('should interpolate normalized MXN measure in simpleFormat with responseTemplate', () => {
      const data = [{ 'Oportunidades.montoTotalMxnSum': 500000 }];
      const template = 'El total consolidado de ventas ganadas es {Oportunidades.montoTotalMxnSum}.';
      const result = formatterService.simpleFormat(data, template);

      expect(result).toMatch(/El total consolidado de ventas ganadas es \$500,000(\.00)? MXN\./);
    });

    it('should interpolate empty braces {} and generic aliases with measure value', () => {
      const data = [{ 'Actividades.count': '3' }];

      // Caso exacto reportado por el usuario con {} vacíos
      const templateEmptyBraces = "El usuario 'admin' tuvo {} actividades el mes pasado.";
      const resEmpty = formatterService.simpleFormat(data, templateEmptyBraces);
      expect(resEmpty).toBe("El usuario 'admin' tuvo 3 actividades el mes pasado.");

      // Alias {total}
      const templateTotal = 'Se encontraron {total} actividades registradas.';
      const resTotal = formatterService.simpleFormat(data, templateTotal);
      expect(resTotal).toBe('Se encontraron 3 actividades registradas.');

      // Alias {count}
      const templateCount = 'Total: {count} actividades.';
      const resCount = formatterService.simpleFormat(data, templateCount);
      expect(resCount).toBe('Total: 3 actividades.');

      // Posicionales múltiples
      const multiData = [{ 'Usuarios.username': 'admin', 'Actividades.count': '3' }];
      const templateMulti = 'El usuario {} tuvo {} actividades el mes pasado.';
      const resMulti = formatterService.simpleFormat(multiData, templateMulti);
      expect(resMulti).toBe('El usuario admin tuvo 3 actividades el mes pasado.');
    });

    it('should format multiple rows with respective currencies (USD vs MXN)', () => {
      const data = [
        {
          'Oportunidades.nombreProyecto': 'Licenciamiento Cloud',
          'Oportunidades.montoTotal': 100,
          'Oportunidades.moneda': 'USD',
        },
        {
          'Oportunidades.nombreProyecto': 'Consultoría Local',
          'Oportunidades.montoTotal': 50000,
          'Oportunidades.moneda': 'MXN',
        },
      ];

      const result = formatterService.simpleFormat(data);
      expect(result).toContain('1. Licenciamiento Cloud — $100.00 USD');
      expect(result).toContain('2. Consultoría Local — $50,000.00 MXN');
    });

    it('should generate smart summary for monetary results with USD opportunity', () => {
      const data = [
        {
          'Oportunidades.nombreProyecto': 'Comentario prueba',
          'Oportunidades.montoTotal': 100,
          'Oportunidades.moneda': 'USD',
        },
      ];
      const plan: CubeQueryPlan = { intent: 'ANALYTICAL' };
      const summary = formatterService.generateSmartSummary(data, 'cuanto vale la oportunidad Comentario prueba', plan);

      expect(summary).toMatch(/Se encontraron 1 registro con un monto total de \$100(\.00)? USD\./);
    });

    it('should generate smart summary for consolidated MXN sum', () => {
      const data = [
        { 'Oportunidades.montoTotalMxnSum': 150000 },
      ];
      const plan: CubeQueryPlan = { intent: 'ANALYTICAL' };
      const summary = formatterService.generateSmartSummary(data, 'ventas de este mes', plan);

      expect(summary).toMatch(/Se encontraron 1 registro con un monto total de \$150,000(\.00)? MXN\./);
    });

    it('should format multi-entity summary including Empresas', () => {
      const matches: any[] = [
        {
          entityType: 'Empresa',
          id: 'emp-1',
          title: 'Acme Corporation',
          subtitle: 'Correo: info@acme.com | Teléfono: 555-1234',
        },
        {
          entityType: 'Cliente',
          id: 'cli-1',
          title: 'Juan Pérez',
          subtitle: 'Correo: juan@acme.com',
        },
      ];

      const summary = formatterService.formatMultiEntitySummary('Acme', matches);
      expect(summary).toContain('Empresas (1):');
      expect(summary).toContain('• Acme Corporation — Correo: info@acme.com | Teléfono: 555-1234');
      expect(summary).toContain('Clientes (1):');
      expect(summary).toContain('• Juan Pérez — Correo: juan@acme.com');
    });

    it('should clean frontend table data removing UUIDs and technical status', () => {
      const rawData = [
        {
          'Oportunidades.id': 'uuid-123',
          'Oportunidades.nombreProyecto': 'CRM Upgrade',
          'Oportunidades.cuentaOCliente': 'Acme Corp',
          'Oportunidades.montoTotal': 75000,
          'Oportunidades.moneda': 'USD',
          'Oportunidades.stageId': 'uuid-stage',
          'Etapas.stageType': 1,
        },
      ];

      const clean = formatterService.cleanTableDataForFrontend(rawData);
      expect(clean[0]['Oportunidades.id']).toBeUndefined();
      expect(clean[0]['Oportunidades.stageId']).toBeUndefined();
      expect(clean[0]['Etapas.stageType']).toBeUndefined();
      expect(clean[0]['Oportunidades.nombreProyecto']).toBe('CRM Upgrade');
      expect(clean[0]['Oportunidades.cuentaOCliente']).toBe('Acme Corp');
      expect(clean[0]['Oportunidades.montoTotal']).toBe(75000);
      expect(clean[0]['Oportunidades.moneda']).toBe('USD');

      const withClosure = formatterService.cleanTableDataForFrontend([
        {
          'Oportunidades.nombreProyecto': 'Expansión Norte',
          'Oportunidades.estimatedClosureDate': '2026-11-20T00:00:00.000',
        },
      ]);
      expect(withClosure[0]['Fecha estimada de cierre']).toBe('20/11/2026');
      expect(withClosure[0]['Oportunidades.estimatedClosureDate']).toBeUndefined();
    });

    it('should sanitize Gastos table columns avoiding currency false positives, duplicate montoSum and UTC date shift', () => {
      const rawData = [
        {
          'Gastos.id': 'exp-uuid-1',
          'Gastos.concepto': 'Visita técnica',
          'Gastos.monto': '3000.00',
          'Gastos.fecha': '2026-11-13T00:00:00.000',
          'Gastos.montoSum': '3000.00',
        },
      ];

      const clean = formatterService.cleanTableDataForFrontend(rawData);
      expect(clean).toHaveLength(1);
      expect(clean[0]['Gastos.id']).toBeUndefined();
      expect(clean[0]['Gastos.montoSum']).toBeUndefined();
      expect(clean[0]['Concepto']).toBe('Visita técnica');
      expect(clean[0]['Monto']).toBe('3000.00');
      expect(clean[0]['Fecha registro']).toBe('13/11/2026');
    });

    it('should sum multi-row Gastos.montoSum in simpleFormat header and format expense list cleanly', async () => {
      const cubeData = [
        {
          'Gastos.id': 'exp-1',
          'Gastos.concepto': 'Visita técnica',
          'Gastos.monto': '60000.00',
          'Gastos.fecha': '2026-11-13T00:00:00.000',
          'Gastos.montoSum': '60000.00',
        },
        {
          'Gastos.id': 'exp-2',
          'Gastos.concepto': 'Comida con cliente',
          'Gastos.monto': '3000.00',
          'Gastos.fecha': '2026-11-12T00:00:00.000',
          'Gastos.montoSum': '3000.00',
        },
      ];
      const plan: CubeQueryPlan = {
        intent: 'ANALYTICAL',
        detectedEntity: 'Gastos',
        responseTemplate: 'El total de gastos registrados este mes es de {Gastos.montoSum}.',
      };

      const result = await formatterService.formatResults('¿Cuánto he gastado este mes?', cubeData, plan);
      expect(result).toContain('El total de gastos registrados este mes es de $63,000.00 MXN.');
      expect(result).toContain('1. Visita técnica — $60,000.00 MXN (13/11/2026)');
      expect(result).toContain('2. Comida con cliente — $3,000.00 MXN (12/11/2026)');
      expect(result).not.toContain('$0.00 MXN');

      const summary = formatterService.generateSmartSummary([cubeData[1]], 'mis gastos', {
        intent: 'ANALYTICAL',
        detectedEntity: 'Gastos',
      });
      expect(summary).toBe('Se encontraron 1 gasto con un monto total de $3,000.00 MXN.');
    });

    it('should report $0.00 MXN total when opportunities in Prospecto have zero amount ("Por definir") and avoid double-counting montoTotal + montoTotalMxnSum', async () => {
      const zeroProspectoRows = [
        {
          'Oportunidades.id': 'opp-1',
          'Oportunidades.nombreProyecto': 'Evento Canacintra Ensenada',
          'Oportunidades.cuentaOCliente': 'Canacintra Ensenada',
          'Oportunidades.montoTotal': '0.00',
          'Oportunidades.moneda': 'USD',
          'Oportunidades.montoTotalMxnSum': '0.00',
          'Etapas.nombre': 'Prospecto',
        },
        {
          'Oportunidades.id': 'opp-2',
          'Oportunidades.nombreProyecto': 'Landing Page Automation',
          'Oportunidades.cuentaOCliente': 'Inquo',
          'Oportunidades.montoTotal': '0.00',
          'Oportunidades.moneda': 'USD',
          'Oportunidades.montoTotalMxnSum': '0.00',
          'Etapas.nombre': 'Prospecto',
        },
      ];
      const plan: CubeQueryPlan = {
        intent: 'ANALYTICAL',
        detectedEntity: 'Oportunidades',
        cubeQuery: { measures: ['Oportunidades.montoTotalMxnSum'] },
      };

      const res = await formatterService.formatResults('monto de oportunidades en etapa de prospecto', zeroProspectoRows, plan);
      expect(res).toContain('Se encontraron 2 oportunidades con un monto total de $0.00 MXN.');
      expect(res).toContain('1. Evento Canacintra Ensenada (Canacintra Ensenada) — $0.00 USD [Prospecto]');
      expect(res).toContain('2. Landing Page Automation (Inquo) — $0.00 USD [Prospecto]');

      // Verificar que no duplique cuando montoTotal y montoTotalMxnSum vienen en la misma fila
      const mixedRows = [
        {
          'Oportunidades.nombreProyecto': 'Proyecto USD',
          'Oportunidades.montoTotal': '100.00',
          'Oportunidades.moneda': 'USD',
          'Oportunidades.montoTotalMxnSum': '1900.00',
        },
      ];
      const summaryNoDouble = formatterService.generateSmartSummary(mixedRows, 'monto de oportunidades', plan);
      expect(summaryNoDouble).toBe('Se encontraron 1 oportunidad con un monto total de $1,900.00 MXN.');
    });
  });

  describe('WebchatPromptBuilderService - Schemas & Rules', () => {
    let promptBuilder: WebchatPromptBuilderService;

    beforeEach(() => {
      promptBuilder = new WebchatPromptBuilderService();
    });

    it('should build lightweight router prompt with all available domains', () => {
      const routerPrompt = promptBuilder.buildRouterPrompt('user-1', 'admin', 'Admin User');

      expect(routerPrompt).toContain('Agente Orquestador y Clasificador');
      expect(routerPrompt).toContain('"OPORTUNIDADES"');
      expect(routerPrompt).toContain('"TICKETS"');
      expect(routerPrompt).toContain('"CLIENTES_EMPRESAS"');
      expect(routerPrompt).toContain('"ACTIVIDADES"');
      expect(routerPrompt).toContain('"GASTOS"');
      expect(routerPrompt).toContain('"PRODUCTOS"');
      expect(routerPrompt).toContain('"VAGUE_SEARCH"');
      expect(routerPrompt).toContain('"CONVERSATIONAL"');
      expect(routerPrompt.length).toBeLessThan(5000); // Verify it is lightweight
    });

    it('should build specialized domain prompts without losing schema rules', () => {
      const oppPrompt = promptBuilder.buildDomainPrompt('OPORTUNIDADES', 'user-1', 'admin', 'Admin User');
      expect(oppPrompt).toContain('Sub-Agente Especialista en Ventas y Oportunidades');
      expect(oppPrompt).toContain('montoTotalMxnSum');
      expect(oppPrompt).toContain('Etapas.stageType');

      const ticketPrompt = promptBuilder.buildDomainPrompt('TICKETS', 'user-1', 'admin', 'Admin User');
      expect(ticketPrompt).toContain('Sub-Agente Especialista en Mesa de Ayuda y Soporte');
      expect(ticketPrompt).toContain('Tickets.ticketNumber');
      expect(ticketPrompt).toContain('EtapasTicket.stageType');

      const clientPrompt = promptBuilder.buildDomainPrompt('CLIENTES_EMPRESAS', 'user-1', 'admin', 'Admin User');
      expect(clientPrompt).toContain('Sub-Agente Especialista en Directorio de Clientes y Empresas');
      expect(clientPrompt).toContain('Empresas.nombre');
      expect(clientPrompt).toContain('Clientes.nombre');

      const actPrompt = promptBuilder.buildDomainPrompt('ACTIVIDADES', 'user-1', 'admin', 'Admin User');
      expect(actPrompt).toContain('Sub-Agente Especialista en Agenda y Actividades');
      expect(actPrompt).toContain('Actividades.actividad');
      expect(actPrompt).toContain('TiposActividad.nombre');

      const actPromptWithCita = promptBuilder.buildDomainPrompt('ACTIVIDADES', 'user-1', 'admin', 'Admin User', {
        activeActivityTypes: ['Cita', 'Llamada', 'Reunión'],
      });
      expect(actPromptWithCita).toContain('Este tenant TIENE configurado el tipo de actividad "Cita"');

      const expPrompt = promptBuilder.buildDomainPrompt('GASTOS', 'user-1', 'admin', 'Admin User');
      expect(expPrompt).toContain('Sub-Agente Especialista en Finanzas y Gastos');
      expect(expPrompt).toContain('Gastos.montoSum');

      const prodPrompt = promptBuilder.buildDomainPrompt('PRODUCTOS', 'user-1', 'admin', 'Admin User');
      expect(prodPrompt).toContain('Sub-Agente Especialista en Catálogo de Productos y Servicios');
      expect(prodPrompt).toContain('Productos.precioBase');
    });

    it('should include Empresas schema and relationships in prompt', () => {
      const prompt = promptBuilder.buildSystemPrompt('user-1', 'admin', 'Admin User');

      expect(prompt).toContain('**Empresas** (tabla: companies');
      expect(prompt).toContain('Empresas.nombre');
      expect(prompt).toContain('Empresas.correo');
      expect(prompt).toContain('Empresas.telefono');
      expect(prompt).toContain('Empresas.website');
      expect(prompt).toContain('Oportunidades.cuentaOCliente');
    });

    it('should include multi-currency measures and conversion rules in prompt', () => {
      const prompt = promptBuilder.buildSystemPrompt('user-1', 'admin', 'Admin User');

      expect(prompt).toContain('montoTotalMxnSum');
      expect(prompt).toContain('montoLicenciamientoMxnSum');
      expect(prompt).toContain('montoServiciosMxnSum');
      expect(prompt).toContain('montoPromedioMxn');
      expect(prompt).toContain('tipoCambio');
      expect(prompt).toContain('moneda (USD o MXN)');
      expect(prompt).toContain('MULTI-MONEDA Y TOTALES CONSOLIDADOS');
      expect(prompt).toContain('DESGLOSE POR MONEDA');
    });

    it('should include stageType guidance for Oportunidades and Tickets', () => {
      const prompt = promptBuilder.buildSystemPrompt('user-1', 'admin', 'Admin User');

      expect(prompt).toContain('Etapas.stageType');
      expect(prompt).toContain('EtapasTicket.stageType');
      expect(prompt).toContain('0=Abierta/En Proceso/Pipeline, 1=Ganada/Venta Concretada/Cierre Exitoso, 2=Perdida/Cancelada');
      expect(prompt).toContain('0=Abierto/En Proceso/Pendiente, 1=Cerrado/Resuelto/Solucionado');
    });
  });

  describe('WebchatSecurityService - Tenant & Entity Security', () => {
    let securityService: WebchatSecurityService;

    beforeEach(() => {
      securityService = new WebchatSecurityService();
    });

    it('should recognize Empresas as allowed global tenant entity for executives', () => {
      const query = {
        dimensions: ['Empresas.nombre', 'Empresas.correo'],
        filters: [],
      };

      expect(() => {
        securityService.applySecurityFilters(query, '11111111-1111-1111-1111-111111111111', 'executive');
      }).not.toThrow();
    });

    it('should sanitize companyId in UUID filters', () => {
      const query = {
        filters: [
          {
            member: 'Oportunidades.companyId',
            operator: 'equals' as const,
            values: ['invalid-company-id-string'],
          },
          {
            member: 'Clientes.companyId',
            operator: 'equals' as const,
            values: ['22222222-2222-2222-2222-222222222222'],
          },
        ],
      };

      securityService.sanitizeFilters(query, '11111111-1111-1111-1111-111111111111', 'admin');

      // The invalid UUID filter should be stripped
      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].member).toBe('Clientes.companyId');
      expect(query.filters[0].values).toEqual(['22222222-2222-2222-2222-222222222222']);
    });

    it('should transform string usernames in securityFields to Usuarios.username for Admin', () => {
      const query = {
        filters: [
          {
            member: 'Oportunidades.ejecutivoId',
            operator: 'equals' as const,
            values: ['Carlos'],
          },
        ],
      };

      securityService.sanitizeFilters(query, '11111111-1111-1111-1111-111111111111', 'admin');

      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].member).toBe('Usuarios.username');
      expect(query.filters[0].operator).toBe('contains');
      expect(query.filters[0].values).toEqual(['Carlos']);
    });

    it('should replace placeholders in securityFields with admin userId when querying personal data', () => {
      const query = {
        filters: [
          {
            member: 'Oportunidades.ejecutivoId',
            operator: 'equals' as const,
            values: ['me'],
          },
        ],
      };

      securityService.sanitizeFilters(query, '11111111-1111-1111-1111-111111111111', 'admin');

      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].member).toBe('Oportunidades.ejecutivoId');
      expect(query.filters[0].values).toEqual(['11111111-1111-1111-1111-111111111111']);
    });

    it('should strip Usuarios.* filters and force executive own userId for executives', () => {
      const query = {
        filters: [
          {
            member: 'Usuarios.username',
            operator: 'contains' as const,
            values: ['Carlos'],
          },
          {
            member: 'Oportunidades.ejecutivoId',
            operator: 'equals' as const,
            values: ['Carlos'],
          },
        ],
      };

      securityService.sanitizeFilters(query, '99999999-9999-9999-9999-999999999999', 'executive');

      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].member).toBe('Oportunidades.ejecutivoId');
      expect(query.filters[0].values).toEqual(['99999999-9999-9999-9999-999999999999']);
    });

    it('should sanitize nested OR filters and support multi-entity search', () => {
      const query: any = {
        filters: [
          {
            or: [
              {
                member: 'Usuarios.username',
                operator: 'contains',
                values: ['Valeria'],
              },
              {
                member: 'Oportunidades.cuentaOCliente',
                operator: 'contains',
                values: ['Valeria'],
              },
              {
                member: 'Oportunidades.companyId',
                operator: 'equals',
                values: ['invalid-company-id'],
              },
            ],
          },
        ],
      };

      securityService.sanitizeFilters(query, '11111111-1111-1111-1111-111111111111', 'admin');

      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].or).toHaveLength(2);
      expect(query.filters[0].or[0].member).toBe('Usuarios.username');
      expect(query.filters[0].or[1].member).toBe('Oportunidades.cuentaOCliente');
    });

    it('should strip Usuarios.* from nested OR filters for executives', () => {
      const query: any = {
        filters: [
          {
            or: [
              {
                member: 'Usuarios.username',
                operator: 'contains',
                values: ['Valeria'],
              },
              {
                member: 'Oportunidades.cuentaOCliente',
                operator: 'contains',
                values: ['Valeria'],
              },
            ],
          },
        ],
      };

      securityService.sanitizeFilters(query, '99999999-9999-9999-9999-999999999999', 'executive');

      expect(query.filters).toHaveLength(1);
      expect(query.filters[0].or).toHaveLength(1);
      expect(query.filters[0].or[0].member).toBe('Oportunidades.cuentaOCliente');
    });

    it('should drop generic activity terms like Cita/Evento when NOT in catalog and normalize valid types', () => {
      const queryWithCita: any = {
        filters: [
          {
            member: 'TiposActividad.nombre',
            operator: 'equals',
            values: ['Cita'],
          },
        ],
      };

      // Sin 'Cita' en el catálogo: se descarta como término no existente para evitar 0 filas
      securityService.sanitizeFilters(queryWithCita, '11111111-1111-1111-1111-111111111111', 'admin');
      expect(queryWithCita.filters).toHaveLength(0);

      const queryWithReunion: any = {
        filters: [
          {
            member: 'TiposActividad.nombre',
            operator: 'equals',
            values: ['reuniones'],
          },
        ],
      };

      securityService.sanitizeFilters(queryWithReunion, '11111111-1111-1111-1111-111111111111', 'admin');
      expect(queryWithReunion.filters).toHaveLength(1);
      expect(queryWithReunion.filters[0].values).toEqual(['Reunión']); // Normalized
    });

    it('should preserve and normalize Cita when the tenant HAS configured a Cita activity type', () => {
      const queryWithCita: any = {
        filters: [
          {
            member: 'TiposActividad.nombre',
            operator: 'equals',
            values: ['citas'],
          },
        ],
      };

      // Con catálogo dinámico del tenant que sí incluye 'Cita'
      securityService.sanitizeFilters(
        queryWithCita,
        '11111111-1111-1111-1111-111111111111',
        'admin',
        { validActivityTypes: ['Cita', 'Llamada', 'Reunión'] },
      );

      // Ahora el filtro SÍ se preserva y se normaliza a 'Cita'
      expect(queryWithCita.filters).toHaveLength(1);
      expect(queryWithCita.filters[0].values).toEqual(['Cita']);
    });

    it('should preserve Productos.createdAt timeDimension and dimension now that Cube supports it', () => {
      const prodQuery: any = {
        dimensions: ['Productos.nombre', 'Productos.createdAt'],
        filters: [{ member: 'Productos.status', operator: 'equals', values: ['true'] }],
        timeDimensions: [{ dimension: 'Productos.createdAt', dateRange: 'This week' }],
      };

      securityService.sanitizeFilters(prodQuery, '11111111-1111-1111-1111-111111111111', 'admin');

      expect(prodQuery.timeDimensions).toHaveLength(1);
      expect(prodQuery.dimensions).toEqual(['Productos.nombre', 'Productos.createdAt']);
      expect(prodQuery.filters).toHaveLength(1);
    });

    it('should strip LLM-hallucinated own ejecutivoId on global Admin query and rescue explicit stage "Prospecto"', () => {
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const query: any = {
        measures: ['Oportunidades.montoTotalMxnSum'],
        dimensions: ['Oportunidades.nombreProyecto', 'Etapas.nombre'],
        filters: [
          { member: 'Etapas.stageType', operator: 'equals', values: ['0'] },
          { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
          { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
        ],
      };

      securityService.sanitizeFilters(query, adminId, 'admin', {
        validStageNames: ['Prospecto', 'Calificado', 'Estimación', 'Propuesta', 'Negociación', 'Cierre Exitoso', 'Cierre Perdido'],
        question: 'monto de oportunidades en etapa de prospecto',
        username: 'Hector Esparza',
      });

      expect(query.filters).toEqual([
        { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
        { member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] },
      ]);
    });

    it('should preserve own ejecutivoId for Admin when query is in first person ("mis oportunidades en prospecto")', () => {
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const query: any = {
        measures: ['Oportunidades.montoTotalMxnSum'],
        filters: [
          { member: 'Etapas.stageType', operator: 'equals', values: ['0'] },
          { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
          { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
        ],
      };

      securityService.sanitizeFilters(query, adminId, 'admin', {
        validStageNames: ['Prospecto', 'Calificado', 'Estimación', 'Propuesta', 'Negociación'],
        question: 'mis oportunidades en prospecto',
        username: 'Hector Esparza',
      });

      expect(query.filters).toEqual([
        { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
        { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
        { member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] },
      ]);
    });

    it('should always enforce own ejecutivoId for Executive role even on global-phrased stage queries', () => {
      const execId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const query: any = {
        measures: ['Oportunidades.montoTotalMxnSum'],
        filters: [
          { member: 'Etapas.stageType', operator: 'equals', values: ['0'] },
          { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
        ],
      };

      securityService.applySecurityFilters(query, execId, 'executive');
      securityService.sanitizeFilters(query, execId, 'executive', {
        validStageNames: ['Prospecto', 'Calificado'],
        question: 'monto de oportunidades en prospecto',
        username: 'Hector Esparza',
      });

      expect(query.filters).toEqual([
        { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
        { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [execId] },
        { member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] },
      ]);
    });

    it('should strip unrequested LLM limit (e.g. 100) while preserving explicit user limits ("top 5")', () => {
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const unboundedQuery: any = {
        measures: ['Oportunidades.montoTotalMxnSum'],
        dimensions: ['Oportunidades.nombreProyecto', 'Etapas.nombre'],
        filters: [{ member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] }],
        limit: 100,
      };

      securityService.sanitizeFilters(unboundedQuery, adminId, 'admin', {
        question: 'oportunidades en prospecto',
      });
      expect(unboundedQuery.limit).toBeUndefined();

      const topQuery: any = {
        measures: ['Oportunidades.montoTotalMxnSum'],
        dimensions: ['Oportunidades.cuentaOCliente'],
        limit: 5,
      };
      securityService.sanitizeFilters(topQuery, adminId, 'admin', {
        question: 'top 5 clientes por ventas',
      });
      expect(topQuery.limit).toBe(5);
    });
  });

  describe('WebchatEntityMatcherService - Multi-Entity & Mapping', () => {
    let matcherService: WebchatEntityMatcherService;
    const mockExecutor: any = {};
    const mockSecurity: any = {
      isExecutive: jest.fn().mockReturnValue(false),
      applySecurityFilters: jest.fn(),
    };
    const mockDataSource: any = {
      query: jest.fn(),
    };

    beforeEach(() => {
      matcherService = new WebchatEntityMatcherService(
        mockExecutor,
        mockSecurity,
        mockDataSource,
      );
    });

    it('should build multi-entity cube queries including Empresas and Oportunidades with moneda', () => {
      const queries = matcherService.buildMultiEntityCubeQueries('Bimbo', 'admin', 'user-1');

      const empresaQuery = queries.find(q => q.dimensions?.some(d => d.startsWith('Empresas.')));
      expect(empresaQuery).toBeDefined();
      expect(empresaQuery?.dimensions).toContain('Empresas.nombre');
      expect(empresaQuery?.filters?.[0].values).toEqual(['Bimbo']);

      const oppQuery = queries.find(q => q.dimensions?.some(d => d.startsWith('Oportunidades.')));
      expect(oppQuery).toBeDefined();
      expect(oppQuery?.dimensions).toContain('Oportunidades.moneda');
    });

    it('should map Cube.dev rows with Empresas to EntityMatchItem with entityType Empresa', () => {
      const cubeRows = [
        {
          'Empresas.id': 'comp-100',
          'Empresas.nombre': 'Grupo Bimbo S.A.B. de C.V.',
          'Empresas.correo': 'contacto@bimbo.com',
          'Empresas.telefono': '55-1234-5678',
          'Empresas.website': 'https://bimbo.com',
          'Empresas.estatus': true,
        },
      ];

      const items = matcherService.mapCubeRowsToMatchItems(cubeRows);
      expect(items).toHaveLength(1);
      expect(items[0].entityType).toBe('Empresa');
      expect(items[0].id).toBe('comp-100');
      expect(items[0].title).toBe('Grupo Bimbo S.A.B. de C.V.');
      expect(items[0].subtitle).toContain('contacto@bimbo.com');
    });

    it('should map Cube.dev rows with Oportunidades in USD with correct currency label', () => {
      const cubeRows = [
        {
          'Oportunidades.id': 'opp-200',
          'Oportunidades.nombreProyecto': 'Comentario prueba',
          'Oportunidades.montoTotal': 100,
          'Oportunidades.moneda': 'USD',
          'Oportunidades.cuentaOCliente': 'Acme Corp',
        },
      ];

      const items = matcherService.mapCubeRowsToMatchItems(cubeRows);
      expect(items).toHaveLength(1);
      expect(items[0].entityType).toBe('Oportunidad');
      expect(items[0].id).toBe('opp-200');
      expect(items[0].title).toBe('Comentario prueba');
      expect(items[0].subtitle).toContain('Monto: $100 USD');
      expect(items[0].subtitle).toContain('Cuenta: Acme Corp');
    });
  });

  describe('WebchatCubeExecutorService - Natural Language & Relative Date Ranges', () => {
    let cubeExecutor: WebchatCubeExecutorService;
    const mockAiAgentService: any = {
      getCubeApiToken: jest.fn().mockReturnValue('mock-token'),
    };

    beforeEach(() => {
      cubeExecutor = new WebchatCubeExecutorService(mockAiAgentService);
    });

    it('should resolve standard Cube.dev predefined ranges', () => {
      expect(cubeExecutor.resolveDateRange('Today')).toBe('Today');
      expect(cubeExecutor.resolveDateRange('yesterday')).toBe('Yesterday');
      expect(cubeExecutor.resolveDateRange('This week')).toBe('This week');
      expect(cubeExecutor.resolveDateRange('last week')).toBe('Last week');
      expect(cubeExecutor.resolveDateRange('This month')).toBe('This month');
      expect(cubeExecutor.resolveDateRange('last month')).toBe('Last month');
      expect(cubeExecutor.resolveDateRange('This year')).toBe('This year');
      expect(cubeExecutor.resolveDateRange('last year')).toBe('Last year');
      expect(cubeExecutor.resolveDateRange('last 30 days')).toBe('last 30 days');
    });

    it('should resolve tomorrow, mañana, and future single days', () => {
      const tomorrowRes = cubeExecutor.resolveDateRange('Tomorrow');
      expect(Array.isArray(tomorrowRes)).toBe(true);
      expect(tomorrowRes).toHaveLength(2);
      expect(tomorrowRes![0]).toBe(tomorrowRes![1]);
      expect(tomorrowRes![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const mananaRes = cubeExecutor.resolveDateRange('mañana');
      expect(mananaRes).toEqual(tomorrowRes);

      const pasadoMananaRes = cubeExecutor.resolveDateRange('pasado mañana');
      expect(Array.isArray(pasadoMananaRes)).toBe(true);
      expect(pasadoMananaRes![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should resolve relative offsets (dentro de N días, hace N días)', () => {
      const in2Days = cubeExecutor.resolveDateRange('dentro de 2 días');
      expect(Array.isArray(in2Days)).toBe(true);
      expect(in2Days![0]).toBe(in2Days![1]);

      const hace3Days = cubeExecutor.resolveDateRange('hace 3 días');
      expect(Array.isArray(hace3Days)).toBe(true);
      expect(hace3Days![0]).toBe(hace3Days![1]);

      const next7Days = cubeExecutor.resolveDateRange('próximos 7 días');
      expect(Array.isArray(next7Days)).toBe(true);
      expect(next7Days![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(next7Days![1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should resolve future weeks, months, and years', () => {
      const nextWeek = cubeExecutor.resolveDateRange('próxima semana');
      expect(Array.isArray(nextWeek)).toBe(true);
      expect(nextWeek).toHaveLength(2);
      expect(nextWeek![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(nextWeek![1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const nextMonth = cubeExecutor.resolveDateRange('próximo mes');
      expect(Array.isArray(nextMonth)).toBe(true);
      expect(nextMonth![0]).toMatch(/^\d{4}-\d{2}-01$/);

      const nextYear = cubeExecutor.resolveDateRange('próximo año');
      expect(Array.isArray(nextYear)).toBe(true);
      expect(nextYear![0]).toMatch(/^\d{4}-01-01$/);
      expect(nextYear![1]).toMatch(/^\d{4}-12-31$/);
    });

    it('should resolve Spanish textual dates and date arrays', () => {
      const resText = cubeExecutor.resolveDateRange('25 de agosto');
      expect(Array.isArray(resText)).toBe(true);
      expect(resText![0]).toMatch(/^\d{4}-08-25$/);

      const resArray = cubeExecutor.resolveDateRange(['2026-08-25', '2026-08-28']);
      expect(resArray).toEqual(['2026-08-25', '2026-08-28']);

      const resArrayTomorrow = cubeExecutor.resolveDateRange(['Tomorrow', 'Tomorrow']);
      expect(Array.isArray(resArrayTomorrow)).toBe(true);
      expect(resArrayTomorrow![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should resolve textual numbers (hace dos días, hace tres semanas, dentro de dos días)', () => {
      const haceDosDias = cubeExecutor.resolveDateRange('hace dos días');
      expect(Array.isArray(haceDosDias)).toBe(true);
      expect(haceDosDias![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(haceDosDias![0]).toBe(haceDosDias![1]); // Single day

      const haceTresSemanas = cubeExecutor.resolveDateRange('hace tres semanas');
      expect(Array.isArray(haceTresSemanas)).toBe(true);
      expect(haceTresSemanas![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(haceTresSemanas![1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Debe ser un rango de lunes a domingo (diferencia de 6 días)
      const diffDaysWeeks = (new Date(haceTresSemanas![1]).getTime() - new Date(haceTresSemanas![0]).getTime()) / (1000 * 60 * 60 * 24);
      expect(Math.round(diffDaysWeeks)).toBe(6);

      const dentroDeDosDias = cubeExecutor.resolveDateRange('dentro de dos días');
      expect(Array.isArray(dentroDeDosDias)).toBe(true);
      expect(dentroDeDosDias![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should resolve past days of the week (el miércoles pasado, el viernes pasado)', () => {
      const miercolesPasado = cubeExecutor.resolveDateRange('el miércoles pasado');
      expect(Array.isArray(miercolesPasado)).toBe(true);
      expect(miercolesPasado![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(miercolesPasado![0]).toBe(miercolesPasado![1]);

      const viernesPasado = cubeExecutor.resolveDateRange('el viernes pasado');
      expect(Array.isArray(viernesPasado)).toBe(true);
      expect(viernesPasado![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const juevesSemanaPasada = cubeExecutor.resolveDateRange('jueves de la semana pasada');
      expect(Array.isArray(juevesSemanaPasada)).toBe(true);
      expect(juevesSemanaPasada![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('should resolve days from N weeks ago (el lunes de hace 2 semanas, el miércoles de hace dos semanas, el viernes de la semana antepasada)', () => {
      const lunes2Semanas = cubeExecutor.resolveDateRange('el lunes de hace 2 semanas');
      expect(Array.isArray(lunes2Semanas)).toBe(true);
      expect(lunes2Semanas![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(lunes2Semanas![0]).toBe(lunes2Semanas![1]);

      const miercolesDosSemanas = cubeExecutor.resolveDateRange('el miércoles de hace dos semanas');
      expect(Array.isArray(miercolesDosSemanas)).toBe(true);
      expect(miercolesDosSemanas![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const viernesSemanaAntepasada = cubeExecutor.resolveDateRange('el viernes de la semana antepasada');
      expect(Array.isArray(viernesSemanaAntepasada)).toBe(true);
      expect(viernesSemanaAntepasada![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(viernesSemanaAntepasada![0]).toBe(viernesSemanaAntepasada![1]);

      const semanaHace2Semanas = cubeExecutor.resolveDateRange('la semana de hace 2 semanas');
      expect(Array.isArray(semanaHace2Semanas)).toBe(true);
      expect(semanaHace2Semanas![0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(semanaHace2Semanas![1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const hace2Semanas = cubeExecutor.resolveDateRange('hace 2 semanas');
      expect(Array.isArray(hace2Semanas)).toBe(true);
      expect(hace2Semanas).toEqual(semanaHace2Semanas);

      const semanaAntepasada = cubeExecutor.resolveDateRange('la semana antepasada');
      expect(Array.isArray(semanaAntepasada)).toBe(true);
      expect(semanaAntepasada).toEqual(semanaHace2Semanas);
    });

    it('should resolve past months and years (hace 2 meses, el mes de hace 2 meses, el mes antepasado, hace un año)', () => {
      const hace2Meses = cubeExecutor.resolveDateRange('hace 2 meses');
      expect(Array.isArray(hace2Meses)).toBe(true);
      expect(hace2Meses![0]).toMatch(/^\d{4}-\d{2}-01$/);
      expect(hace2Meses![1]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      const mesHace2Meses = cubeExecutor.resolveDateRange('el mes de hace 2 meses');
      expect(Array.isArray(mesHace2Meses)).toBe(true);
      expect(mesHace2Meses![0]).toMatch(/^\d{4}-\d{2}-01$/);
      expect(hace2Meses).toEqual(mesHace2Meses);

      const mesAntepasado = cubeExecutor.resolveDateRange('el mes antepasado');
      expect(Array.isArray(mesAntepasado)).toBe(true);
      expect(mesAntepasado).toEqual(mesHace2Meses);

      const haceUnAno = cubeExecutor.resolveDateRange('hace un año');
      expect(Array.isArray(haceUnAno)).toBe(true);
      expect(haceUnAno![0]).toMatch(/^\d{4}-01-01$/);
      expect(haceUnAno![1]).toMatch(/^\d{4}-12-31$/);

      const anoAntepasado = cubeExecutor.resolveDateRange('el año antepasado');
      expect(Array.isArray(anoAntepasado)).toBe(true);
      expect(anoAntepasado![0]).toMatch(/^\d{4}-01-01$/);
      expect(anoAntepasado![1]).toMatch(/^\d{4}-12-31$/);
    });

    it('should auto-paginate beyond 100 records using offset when Cube truncates unbounded queries at 100 rows', async () => {
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        'Oportunidades.id': `opp-${i + 1}`,
        'Oportunidades.nombreProyecto': `Proyecto ${i + 1}`,
        'Etapas.nombre': 'Prospecto',
      }));
      const page2 = Array.from({ length: 75 }, (_, i) => ({
        'Oportunidades.id': `opp-${i + 101}`,
        'Oportunidades.nombreProyecto': `Proyecto ${i + 101}`,
        'Etapas.nombre': 'Prospecto',
      }));

      const originalFetch = global.fetch;
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: page1, annotation: { measures: {}, dimensions: {} } }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ data: page2, annotation: { measures: {}, dimensions: {} } }),
        });
      global.fetch = fetchMock as any;

      try {
        const res = await cubeExecutor.executeCubeQuery({
          dimensions: ['Oportunidades.nombreProyecto', 'Etapas.nombre'],
          filters: [{ member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] }],
        });

        expect(res.data).toHaveLength(175);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const firstCallBody = JSON.parse(fetchMock.mock.calls[0][1].body);
        const secondCallBody = JSON.parse(fetchMock.mock.calls[1][1].body);
        expect(firstCallBody.query.limit).toBe(10000);
        expect(firstCallBody.query.filters).toEqual([
          { member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] },
        ]);
        expect(secondCallBody.query.offset).toBe(100);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe('WebchatResponseFormatterService - StageType Comparatives & Null Handling', () => {
    let formatterService: WebchatResponseFormatterService;
    const mockAiAgentService: any = { invokeLanguageModel: jest.fn() };
    const mockStageRepo: any = { findOne: jest.fn() };
    const mockTicketStageRepo: any = { findOne: jest.fn() };

    beforeEach(() => {
      formatterService = new WebchatResponseFormatterService(
        mockAiAgentService,
        mockStageRepo,
        mockTicketStageRepo,
      );
    });

    it('should format stageType comparative summary for opportunities including null stages', async () => {
      const cubeData = [
        { 'Etapas.stageType': 0, 'Oportunidades.count': '6', 'Oportunidades.montoTotalMxnSum': '4302430.00' },
        { 'Etapas.stageType': 1, 'Oportunidades.count': '2', 'Oportunidades.montoTotalMxnSum': '300.00' },
        { 'Etapas.stageType': 2, 'Oportunidades.count': '1', 'Oportunidades.montoTotalMxnSum': '0.00' },
        { 'Etapas.stageType': null, 'Oportunidades.count': '4', 'Oportunidades.montoTotalMxnSum': '703000.00' },
      ];

      const plan: CubeQueryPlan = {
        intent: 'ANALYTICAL',
        detectedEntity: 'Oportunidades',
        responseTemplate: 'Comparativa de oportunidades por etapa:',
      };

      const result = await formatterService.formatResults('comparativa entre abiertas y ganadas', cubeData, plan);

      expect(result).toContain('Resumen comparativo de oportunidades:');
      expect(result).toContain('• En Pipeline (Abiertas): 6 oportunidades — $4,302,430.00 MXN');
      expect(result).toContain('• Ventas Ganadas: 2 oportunidades — $300.00 MXN');
      expect(result).toContain('• Perdidas / Canceladas: 1 oportunidad — $0.00 MXN');
      expect(result).toContain('• Sin etapa clasificada: 4 oportunidades — $703,000.00 MXN');
    });

    it('should format ticket stageType comparative summary', async () => {
      const cubeData = [
        { 'EtapasTicket.stageType': 0, 'Tickets.count': '5' },
        { 'EtapasTicket.stageType': 1, 'Tickets.count': '12' },
      ];

      const plan: CubeQueryPlan = {
        intent: 'ANALYTICAL',
        detectedEntity: 'Tickets',
        responseTemplate: 'Comparativa de tickets:',
      };

      const result = await formatterService.formatResults('tickets abiertos vs cerrados', cubeData, plan);

      expect(result).toContain('Resumen de tickets de soporte:');
      expect(result).toContain('• Tickets Abiertos / En Proceso: 5 tickets');
      expect(result).toContain('• Tickets Resueltos / Cerrados: 12 tickets');
    });

    it('should map stageType to readable "Tipo de Etapa" in cleanTableDataForFrontend for aggregated queries', () => {
      const data = [
        { 'Etapas.stageType': 0, 'Oportunidades.count': '6', 'Oportunidades.montoTotalMxnSum': 4302430 },
        { 'Etapas.stageType': 1, 'Oportunidades.count': '2', 'Oportunidades.montoTotalMxnSum': 300 },
        { 'Etapas.stageType': null, 'Oportunidades.count': '4', 'Oportunidades.montoTotalMxnSum': 703000 },
      ];

      const clean = formatterService.cleanTableDataForFrontend(data);

      expect(clean).toHaveLength(3);
      expect(clean[0]['Tipo de Etapa']).toBe('Abierta / En Pipeline');
      expect(clean[1]['Tipo de Etapa']).toBe('Ganada / Venta Concretada');
      expect(clean[2]['Tipo de Etapa']).toBe('Sin etapa definida');
    });

    it('should build executive summary WITHOUT numbered text list when omitRowList is true (table mode)', async () => {
      const rows = Array.from({ length: 175 }, (_, idx) => {
        if (idx < 40) {
          return {
            'Oportunidades.id': `opp-${idx + 1}`,
            'Oportunidades.nombreProyecto': `Proyecto MXN ${idx + 1}`,
            'Oportunidades.montoTotal': '10000.00',
            'Oportunidades.moneda': 'MXN',
            'Oportunidades.montoTotalMxnSum': '10000.00',
            'Etapas.nombre': 'Prospecto',
          };
        }
        if (idx < 45) {
          return {
            'Oportunidades.id': `opp-${idx + 1}`,
            'Oportunidades.nombreProyecto': `Proyecto USD ${idx + 1}`,
            'Oportunidades.montoTotal': '1000.00',
            'Oportunidades.moneda': 'USD',
            'Oportunidades.montoTotalMxnSum': '20000.00',
            'Etapas.nombre': 'Prospecto',
          };
        }
        return {
          'Oportunidades.id': `opp-${idx + 1}`,
          'Oportunidades.nombreProyecto': `Proyecto Por Definir ${idx + 1}`,
          'Oportunidades.montoTotal': '0.00',
          'Oportunidades.moneda': 'MXN',
          'Oportunidades.montoTotalMxnSum': '0.00',
          'Etapas.nombre': 'Prospecto',
        };
      });

      const plan: CubeQueryPlan = {
        intent: 'ANALYTICAL',
        detectedEntity: 'Oportunidades',
        cubeQuery: { measures: ['Oportunidades.montoTotalMxnSum'] },
        responseTemplate: 'El monto total de oportunidades en etapa Prospecto es de {Oportunidades.montoTotalMxnSum}.',
      };

      const answer = await formatterService.formatResults(
        'oportunidades en prospecto',
        rows,
        plan,
        undefined,
        { omitRowList: true },
      );

      expect(answer).toContain('**175 oportunidades**');
      expect(answer).toContain('**Prospecto**');
      expect(answer).toContain('$500,000.00 MXN');
      expect(answer).toContain('**Con monto cotizado:** 45 oportunidades');
      expect(answer).toContain('**Monto por definir ($0.00):** 130 oportunidades');
      expect(answer).toContain('tabla inferior');
      // Verificar que NO incluya lista numerada duplicada
      expect(answer).not.toMatch(/^\s*1\.\s+/m);
      expect(answer).not.toContain('100. Proyecto');
    });
  });

  describe('WebchatService - End-to-End Pipeline Regression ("oportunidades en prospecto")', () => {
    it('should override LLM VAGUE_SEARCH on "oportunidades en prospecto", strip hallucinated admin ejecutivoId, paginate all 175 rows and return executive summary + table only', async () => {
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const mockAiAgent: any = {
        invokeLanguageModel: jest
          .fn()
          // 1) Simular Router LLM degradando "oportunidades en prospecto" a VAGUE_SEARCH con "prospección"
          .mockResolvedValueOnce(
            JSON.stringify({
              thought: 'Búsqueda vaga',
              intent: 'VAGUE_SEARCH',
              domain: 'VAGUE_SEARCH',
              canonicalSearchTerm: 'oportunidades en prospección',
            }),
          )
          // 2) Simular Sub-Agente OPORTUNIDADES inyectando stageType=0, ejecutivoId propio y limit=100
          .mockResolvedValueOnce(
            JSON.stringify({
              thought: 'Oportunidades en prospecto',
              intent: 'ANALYTICAL',
              detectedEntity: 'Oportunidades',
              cubeQuery: {
                measures: ['Oportunidades.montoTotalMxnSum'],
                dimensions: [
                  'Oportunidades.nombreProyecto',
                  'Oportunidades.cuentaOCliente',
                  'Oportunidades.montoTotal',
                  'Oportunidades.moneda',
                  'Etapas.nombre',
                ],
                filters: [
                  { member: 'Etapas.stageType', operator: 'equals', values: ['0'] },
                  { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
                  { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
                ],
                limit: 100,
              },
              responseTemplate: 'Oportunidades en Prospecto:',
            }),
          ),
        sanitizeJsonOutput: (s: string) => s,
        getCubeApiToken: jest.fn().mockReturnValue('mock-token'),
        commitTurnConsumption: jest.fn().mockResolvedValue(null),
      };

      const security = new WebchatSecurityService();
      const cubeExec = new WebchatCubeExecutorService(mockAiAgent);
      const matcher = new WebchatEntityMatcherService(cubeExec, security, { query: jest.fn() } as any);
      const planner = new WebchatQueryPlannerService(mockAiAgent, matcher);
      const formatter = new WebchatResponseFormatterService(
        mockAiAgent,
        { findOne: jest.fn().mockResolvedValue(null) } as any,
        { findOne: jest.fn().mockResolvedValue(null) } as any,
      );
      const actionExec: any = {
        getActiveActivityTypeNames: jest.fn().mockResolvedValue(['Llamada', 'Reunión']),
        getActiveOpportunityStages: jest.fn().mockResolvedValue([
          { name: 'Prospecto', stageType: 0 },
          { name: 'Calificado', stageType: 0 },
          { name: 'Propuesta', stageType: 0 },
        ]),
      };

      const service = new WebchatService(
        mockAiAgent,
        new WebchatPromptBuilderService(),
        planner,
        security,
        cubeExec,
        matcher,
        formatter,
        actionExec,
      );

      const page1 = Array.from({ length: 100 }, (_, i) => ({
        'Oportunidades.id': `opp-${i + 1}`,
        'Oportunidades.nombreProyecto': `Oportunidad ${i + 1}`,
        'Oportunidades.cuentaOCliente': 'Cliente Demo',
        'Oportunidades.montoTotal': i === 0 ? '2650000.00' : '0.00',
        'Oportunidades.moneda': 'MXN',
        'Oportunidades.montoTotalMxnSum': i === 0 ? '2650000.00' : '0.00',
        'Etapas.nombre': 'Prospecto',
      }));
      const page2 = Array.from({ length: 75 }, (_, i) => ({
        'Oportunidades.id': `opp-${i + 101}`,
        'Oportunidades.nombreProyecto': `Oportunidad ${i + 101}`,
        'Oportunidades.cuentaOCliente': 'Cliente Demo',
        'Oportunidades.montoTotal': '0.00',
        'Oportunidades.moneda': 'MXN',
        'Oportunidades.montoTotalMxnSum': '0.00',
        'Etapas.nombre': 'Prospecto',
      }));

      const originalFetch = global.fetch;
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: page1, annotation: { measures: {}, dimensions: {} } }) })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ data: page2, annotation: { measures: {}, dimensions: {} } }) });
      global.fetch = fetchMock as any;

      try {
        const res = await service.processQuery(
          'oportunidades en prospecto',
          adminId,
          'admin',
          'Jonathan Amador',
          [],
        );

        expect(fetchMock).toHaveBeenCalledTimes(2);
        const cubeBody = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(cubeBody.query.limit).toBe(10000);
        expect(cubeBody.query.filters).toEqual([
          { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
          { member: 'Etapas.nombre', operator: 'equals', values: ['Prospecto'] },
        ]);

        expect(res.data).toHaveLength(175);
        expect(res.answer).toContain('**175 oportunidades**');
        expect(res.answer).toContain('**Prospecto**');
        expect(res.answer).toContain('$2,650,000.00 MXN');
        expect(res.answer).toContain('**Con monto cotizado:** 1 oportunidad');
        expect(res.answer).toContain('**Monto por definir ($0.00):** 174 oportunidades');
        expect(res.answer).not.toMatch(/^\s*1\.\s+/m);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe('Temporal Granularities, Auto-Repair, First-Person Verbs & Post-Cube Analytical Synthesis', () => {
    it('should resolve explicit years, quarters and month-year strings in resolveDateRange', () => {
      const mockAiAgent: any = { getCubeApiToken: jest.fn().mockReturnValue('mock-token') };
      const cubeExec = new WebchatCubeExecutorService(mockAiAgent);

      expect(cubeExec.resolveDateRange('2026')).toEqual(['2026-01-01', '2026-12-31']);
      expect(cubeExec.resolveDateRange('año 2026')).toEqual(['2026-01-01', '2026-12-31']);
      expect(cubeExec.resolveDateRange('Q1 2026')).toEqual(['2026-01-01', '2026-03-31']);
      expect(cubeExec.resolveDateRange('primer trimestre de 2026')).toEqual(['2026-01-01', '2026-03-31']);
      expect(cubeExec.resolveDateRange('noviembre 2026')).toEqual(['2026-11-01', '2026-11-30']);
      expect(cubeExec.resolveDateRange('2026-11')).toEqual(['2026-11-01', '2026-11-30']);
    });

    it('should auto-repair hallucinated Oportunidades.createdAtMonth and createdAtQuarter to timeDimensions granularity before Cube execution', async () => {
      const mockAiAgent: any = { getCubeApiToken: jest.fn().mockReturnValue('mock-token') };
      const cubeExec = new WebchatCubeExecutorService(mockAiAgent);

      const originalFetch = global.fetch;
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          data: [
            { 'Oportunidades.createdAt.month': '2026-11-01T00:00:00.000', 'Oportunidades.count': '187' },
            { 'Oportunidades.createdAt.month': '2026-10-01T00:00:00.000', 'Oportunidades.count': '49' },
          ],
          annotation: { measures: {}, dimensions: {} },
        }),
      });
      global.fetch = fetchMock as any;

      try {
        const res = await cubeExec.executeCubeQuery({
          measures: ['Oportunidades.count'],
          dimensions: ['Oportunidades.createdAtMonth'],
          timeDimensions: [{ dimension: 'Oportunidades.createdAt', dateRange: '2026' }],
          order: { 'Oportunidades.createdAtMonth': 'asc' },
        });

        expect(res.error).toBeUndefined();
        expect(res.data).toHaveLength(2);
        const sentBody = JSON.parse(fetchMock.mock.calls[0][1].body);
        expect(sentBody.query.dimensions).toBeUndefined();
        expect(sentBody.query.measures).toEqual(['Oportunidades.count']);
        expect(sentBody.query.timeDimensions).toEqual([
          {
            dimension: 'Oportunidades.createdAt',
            granularity: 'month',
            dateRange: ['2026-01-01', '2026-12-31'],
          },
        ]);
        expect(sentBody.query.order).toEqual([['Oportunidades.createdAt', 'asc']]);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('should return structured error instead of empty data when Cube.dev responds HTTP 400', async () => {
      const mockAiAgent: any = { getCubeApiToken: jest.fn().mockReturnValue('mock-token') };
      const cubeExec = new WebchatCubeExecutorService(mockAiAgent);

      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: async () => '{"type":"UserError","error":"Invalid member"}',
      }) as any;

      try {
        const res = await cubeExec.executeCubeQuery({ measures: ['Oportunidades.invalido'] as any });
        expect(res.data).toEqual([]);
        expect(res.error).toEqual({
          status: 400,
          message: '{"type":"UserError","error":"Invalid member"}',
          isSchemaError: true,
        });
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('should preserve own ejecutivoId for Admin when phrasing uses "di de alta" or "agregue" and strip on global "tuvimos en general"', () => {
      const security = new WebchatSecurityService();
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';

      expect(security.isPersonalFirstPersonQuery('que mes del 2026 agregue mas oportunidades?', 'Admin')).toBe(true);
      expect(security.isPersonalFirstPersonQuery('cuales son los meses que di mas oportunidades de alta?', 'Admin')).toBe(true);
      expect(
        security.isPersonalFirstPersonQuery(
          'De acuerdo al numero de oportunidades que tuvimos en general en el 2026',
          'Admin',
        ),
      ).toBe(false);

      const personalQuery: any = {
        measures: ['Oportunidades.count'],
        filters: [
          { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
          { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
        ],
      };
      security.sanitizeFilters(personalQuery, adminId, 'admin', {
        question: 'que mes del 2026 agregue mas oportunidades?',
        username: 'Admin',
      });
      expect(personalQuery.filters).toContainEqual({
        member: 'Oportunidades.ejecutivoId',
        operator: 'equals',
        values: [adminId],
      });
    });

    it('should preserve and format time granularity buckets in cleanTableDataForFrontend and safely evaluate/clean template expressions', () => {
      const formatter = new WebchatResponseFormatterService(
        { invokeLanguageModel: jest.fn() } as any,
        { findOne: jest.fn() } as any,
        { findOne: jest.fn() } as any,
      );

      const cleanMonthly = formatter.cleanTableDataForFrontend([
        { 'Oportunidades.createdAt.month': '2026-11-01T00:00:00.000', 'Oportunidades.count': '187' },
        { 'Oportunidades.createdAt.month': '2026-10-01T00:00:00.000', 'Oportunidades.count': '49' },
      ]);
      expect(cleanMonthly).toEqual([
        { Mes: 'Noviembre 2026', Oportunidades: 187 },
        { Mes: 'Octubre 2026', Oportunidades: 49 },
      ]);

      const cleanQuarterly = formatter.cleanTableDataForFrontend([
        { 'Oportunidades.createdAt.quarter': '2026-04-01T00:00:00.000', 'Oportunidades.count': '10' },
        { 'Oportunidades.createdAt.quarter': '2026-10-01T00:00:00.000', 'Oportunidades.count': '226' },
      ]);
      expect(cleanQuarterly).toEqual([
        { Trimestre: 'Q2 2026', Oportunidades: 10 },
        { Trimestre: 'Q4 2026', Oportunidades: 226 },
      ]);

      // Safe expression evaluation fallback (no leaked {Oportunidades.count * 1.2})
      const rendered = formatter.simpleFormat(
        [{ 'Oportunidades.count': 236 }],
        'En 2026 hubo {Oportunidades.count} oportunidades. Con +20% son {Oportunidades.count * 1.2} y sin {desconocido expr}.',
      );
      expect(rendered).toContain('236');
      expect(rendered).toContain('283.2');
      expect(rendered).not.toContain('{');
      expect(rendered).not.toContain('}');
    });

    it('should handle end-to-end growth projection, Q/monthly proportional distribution (290), and Cube 400 self-healing retry in WebchatService', async () => {
      const adminId = '3d1d28f1-0a90-42bb-b4d3-63f1acc03601';
      const createServiceWithMock = (llmResponses: string[], fetchImpl: jest.Mock) => {
        const mockAiAgent: any = {
          invokeLanguageModel: jest.fn(),
          sanitizeJsonOutput: (s: string) => s,
          getCubeApiToken: jest.fn().mockReturnValue('mock-token'),
          commitTurnConsumption: jest.fn().mockResolvedValue(null),
        };
        for (const r of llmResponses) {
          mockAiAgent.invokeLanguageModel.mockResolvedValueOnce(r);
        }
        const security = new WebchatSecurityService();
        const cubeExec = new WebchatCubeExecutorService(mockAiAgent);
        const matcher = new WebchatEntityMatcherService(cubeExec, security, { query: jest.fn() } as any);
        const planner = new WebchatQueryPlannerService(mockAiAgent, matcher);
        const formatter = new WebchatResponseFormatterService(
          mockAiAgent,
          { findOne: jest.fn().mockResolvedValue(null) } as any,
          { findOne: jest.fn().mockResolvedValue(null) } as any,
        );
        const actionExec: any = {
          getActiveActivityTypeNames: jest.fn().mockResolvedValue(['Llamada']),
          getActiveOpportunityStages: jest.fn().mockResolvedValue([{ name: 'Prospecto', stageType: 0 }]),
        };
        const service = new WebchatService(
          mockAiAgent,
          new WebchatPromptBuilderService(),
          planner,
          security,
          cubeExec,
          matcher,
          formatter,
          actionExec,
        );
        return { service, mockAiAgent, fetchMock: fetchImpl };
      };

      const originalFetch = global.fetch;

      try {
        // 1) Turno 1: Crecimiento 20% sobre 2026 (AI-First + Síntesis)
        const fetchTurn1 = jest.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ data: [{ 'Oportunidades.count': '236' }], annotation: { measures: {}, dimensions: {} } }),
        });
        global.fetch = fetchTurn1 as any;

        const turn1Setup = createServiceWithMock(
          [
            JSON.stringify({ intent: 'ANALYTICAL', domain: 'OPORTUNIDADES', actionPlan: null }),
            JSON.stringify({
              intent: 'ANALYTICAL',
              detectedEntity: 'Oportunidades',
              cubeQuery: {
                measures: ['Oportunidades.count'],
                filters: [{ member: 'Oportunidades.archived', operator: 'equals', values: ['false'] }],
                timeDimensions: [{ dimension: 'Oportunidades.createdAt', dateRange: ['2026-01-01', '2026-12-31'] }],
              },
              requiresPostCalculation: true,
              calculationSpec: { type: 'growth', growthRate: 0.2 },
              responseTemplate: 'En 2026 hubo {Oportunidades.count} oportunidades.',
            }),
            JSON.stringify({
              answer: 'En 2026 hubo 236 oportunidades. Con un crecimiento del 20%, en 2027 deberías tener 283.2 oportunidades (aprox. 283).',
              computedRows: [],
            }),
          ],
          fetchTurn1,
        );

        const res1 = await turn1Setup.service.processQuery(
          'De acuerdo al numero de oportunidades que tuvimos en general en el 2026, y si espero un crecimiento de un 20% cuantas son las que deberíamos tener durante el 2027?',
          adminId,
          'admin',
          'Admin User',
          [],
        );
        expect(res1.answer).toContain('236');
        expect(res1.answer).toContain('283');
        expect(res1.answer).not.toContain('{Oportunidades.count');
        expect(res1.data).toEqual([]);

        // 2) Turno 3: Reparto de 290 oportunidades por mes usando Fallback Matemático Determinista si síntesis LLM falla
        const fetchTurn3 = jest.fn().mockResolvedValue({
          ok: true,
          json: async () => ({
            data: [
              { 'Oportunidades.createdAt.month': '2026-10-01T00:00:00.000', 'Oportunidades.count': '49' },
              { 'Oportunidades.createdAt.month': '2026-11-01T00:00:00.000', 'Oportunidades.count': '187' },
            ],
            annotation: { measures: {}, dimensions: {} },
          }),
        });
        global.fetch = fetchTurn3 as any;

        const turn3Setup = createServiceWithMock(
          [
            JSON.stringify({ intent: 'ANALYTICAL', domain: 'OPORTUNIDADES', actionPlan: null }),
            JSON.stringify({
              intent: 'ANALYTICAL',
              detectedEntity: 'Oportunidades',
              cubeQuery: {
                measures: ['Oportunidades.count'],
                filters: [{ member: 'Oportunidades.archived', operator: 'equals', values: ['false'] }],
                timeDimensions: [{ dimension: 'Oportunidades.createdAt', granularity: 'month', dateRange: ['2026-01-01', '2026-12-31'] }],
              },
              requiresPostCalculation: true,
              calculationSpec: { type: 'distribution', targetValue: 290 },
            }),
            'invalid-json-from-synthesis', // fuerza fallback matemático determinista
          ],
          fetchTurn3,
        );

        const res3 = await turn3Setup.service.processQuery(
          'si son 290 oportunidades para el 2027 como se deberían de repartir esas oportunidades por mes de acuerdo al volumen que se da de alta cada mes',
          adminId,
          'admin',
          'Admin User',
          [],
        );
        expect(res3.answer).toContain('290');
        expect(res3.answer).toContain('Octubre 2026');
        expect(res3.answer).toContain('Noviembre 2026');
        expect(res3.data).toHaveLength(2);
        const totalProyeccion = (res3.data || []).reduce((acc, r) => acc + Number(r['Proyección'] || 0), 0);
        expect(totalProyeccion).toBe(290);

        // 3) Turno 6: Auto-reparación ante error 400 de Cube y preservación de ejecutivoId para Admin
        const fetchTurn6 = jest
          .fn()
          .mockResolvedValueOnce({
            ok: false,
            status: 400,
            text: async () => '{"type":"UserError","error":"\'badField\' not found"}',
          })
          .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
              data: [
                { 'Oportunidades.createdAt.month': '2026-11-01T00:00:00.000', 'Oportunidades.count': '120' },
                { 'Oportunidades.createdAt.month': '2026-10-01T00:00:00.000', 'Oportunidades.count': '30' },
              ],
              annotation: { measures: {}, dimensions: {} },
            }),
          });
        global.fetch = fetchTurn6 as any;

        const turn6Setup = createServiceWithMock(
          [
            JSON.stringify({ intent: 'ANALYTICAL', domain: 'OPORTUNIDADES', actionPlan: null }),
            JSON.stringify({
              intent: 'ANALYTICAL',
              detectedEntity: 'Oportunidades',
              cubeQuery: {
                measures: ['Oportunidades.count'],
                dimensions: ['Oportunidades.badField'],
                filters: [
                  { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
                  { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
                ],
              },
            }),
            // Respuesta del repair prompt
            JSON.stringify({
              intent: 'ANALYTICAL',
              detectedEntity: 'Oportunidades',
              cubeQuery: {
                measures: ['Oportunidades.count'],
                filters: [
                  { member: 'Oportunidades.archived', operator: 'equals', values: ['false'] },
                  { member: 'Oportunidades.ejecutivoId', operator: 'equals', values: [adminId] },
                ],
                timeDimensions: [{ dimension: 'Oportunidades.createdAt', granularity: 'month', dateRange: ['2026-01-01', '2026-12-31'] }],
                order: { 'Oportunidades.count': 'desc' },
              },
            }),
          ],
          fetchTurn6,
        );

        const res6 = await turn6Setup.service.processQuery(
          'que mes del 2026 agregue mas oportunidades?',
          adminId,
          'admin',
          'Admin User',
          [],
        );
        expect(fetchTurn6).toHaveBeenCalledTimes(2);
        const repairedBody = JSON.parse(fetchTurn6.mock.calls[1][1].body);
        expect(repairedBody.query.filters).toContainEqual({
          member: 'Oportunidades.ejecutivoId',
          operator: 'equals',
          values: [adminId],
        });
        expect(res6.answer).toContain('Noviembre 2026');
        expect(res6.answer).toContain('120');
        expect(res6.data).toEqual([
          { Mes: 'Noviembre 2026', Oportunidades: 120 },
          { Mes: 'Octubre 2026', Oportunidades: 30 },
        ]);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });
});
