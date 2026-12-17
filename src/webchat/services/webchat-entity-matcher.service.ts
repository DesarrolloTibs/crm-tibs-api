import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { TenantContextService } from '../../tenancy/tenant-context.service';
import { WebchatCubeExecutorService } from './webchat-cube-executor.service';
import { WebchatSecurityService } from './webchat-security.service';
import { CubeQuery, EntityMatchItem } from '../interfaces/webchat.interfaces';
import {
  normalizeText,
  rankEntitiesByRelevance,
  PG_TRANSLATE_EXPRESSION,
} from './webchat-entity-ranker.util';

@Injectable()
export class WebchatEntityMatcherService {
  private readonly logger = new Logger('WebchatEntityMatcherService');

  constructor(
    private readonly cubeExecutor: WebchatCubeExecutorService,
    private readonly securityService: WebchatSecurityService,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Determina de forma heurística si una consulta es "vaga" (ej: solo un nombre, marca o término corto).
   */
  isVagueQuery(question: string): boolean {
    if (!question) return false;
    const clean = question.trim().toLowerCase();

    // Palabras que denotan intenciones analíticas, temporales, métricas o preguntas de negocio
    const analyticalKeywords = [
      'cuanto', 'cuánto', 'cuantos', 'cuántos', 'cuantas', 'cuántas', 'total', 'suma', 'promedio',
      'top', 'mes', 'año', 'ano', 'semana', 'dashboard', 'grafica', 'gráfica',
      'ganadas', 'perdidas', 'abiertos', 'cerrados', 'cerradas', 'reporte',
      'vendido', 'vendi', 'vendí', 'ventas', 'venta', 'pipeline', 'gastos', 'gasto', 'gastado',
      'ingresos', 'ingreso', 'cotizado', 'cotizaciones', 'cotizacion', 'cotización',
      'tickets', 'ticket', 'oportunidades', 'oportunidad', 'actividades', 'actividad',
      'precio', 'costo', 'precios', 'costos', 'catalogo', 'catálogo', 'productos',
      'empresas', 'empresa', 'cuentas', 'cuenta',
    ];

    if (analyticalKeywords.some(kw => clean.includes(kw))) {
      return false;
    }

    if (clean.includes('?') || clean.includes('¿')) {
      return false;
    }

    const words = clean.split(/\s+/).filter(w => w.length > 0);
    // Consultas de 1 a 3 palabras que correspondan únicamente a nombres propios
    return words.length >= 1 && words.length <= 3;
  }

  /**
   * Genera consultas para la Capa Semántica dirigidas a múltiples entidades candidatas
   * (Clientes, Empresas, Usuarios, Productos, Oportunidades, Tickets).
   */
  buildMultiEntityCubeQueries(searchTerm: string, userRole: string, userId: string): CubeQuery[] {
    const cleanSearch = searchTerm.trim().slice(0, 200);
    if (!cleanSearch) return [];

    const isExec = this.securityService.isExecutive(userRole);
    const queries: CubeQuery[] = [];

    // 1. Clientes (Buscar por nombre, apellido o correo)
    queries.push({
      dimensions: [
        'Clientes.nombre',
        'Clientes.apellido',
        'Clientes.correo',
        'Clientes.telefono',
        'Clientes.category',
        'Clientes.estatus',
      ],
      filters: [
        {
          member: 'Clientes.nombre',
          operator: 'contains',
          values: [cleanSearch],
        },
      ],
      limit: 5,
    });

    // 2. Empresas (Cuentas corporativas)
    queries.push({
      dimensions: [
        'Empresas.nombre',
        'Empresas.correo',
        'Empresas.telefono',
        'Empresas.website',
        'Empresas.direccion',
        'Empresas.estatus',
      ],
      filters: [
        {
          member: 'Empresas.nombre',
          operator: 'contains',
          values: [cleanSearch],
        },
      ],
      limit: 5,
    });

    // 3. Productos (Catálogo)
    queries.push({
      dimensions: [
        'Productos.id',
        'Productos.nombre',
        'Productos.descripcion',
        'Productos.precioBase',
        'Productos.unidadMedida',
        'Productos.status',
      ],
      filters: [
        {
          member: 'Productos.nombre',
          operator: 'contains',
          values: [cleanSearch],
        },
      ],
      limit: 5,
    });

    // 4. Usuarios (Solo para SuperAdmin y Admin)
    if (!isExec) {
      queries.push({
        dimensions: [
          'Usuarios.id',
          'Usuarios.username',
          'Usuarios.correo',
          'Usuarios.role',
          'Usuarios.status',
        ],
        filters: [
          {
            member: 'Usuarios.username',
            operator: 'contains',
            values: [cleanSearch],
          },
          {
            member: 'Usuarios.status',
            operator: 'equals',
            values: ['true'],
          },
        ],
        limit: 5,
      });
    }

    // 5. Oportunidades
    const oppQuery: CubeQuery = {
      dimensions: [
        'Oportunidades.id',
        'Oportunidades.nombreProyecto',
        'Oportunidades.cuentaOCliente',
        'Oportunidades.montoTotal',
        'Oportunidades.moneda',
        'Oportunidades.clienteId',
      ],
      filters: [
        {
          member: 'Oportunidades.nombreProyecto',
          operator: 'contains',
          values: [cleanSearch],
        },
      ],
      limit: 5,
    };
    this.securityService.applySecurityFilters(oppQuery, userId, userRole);
    queries.push(oppQuery);

    // 6. Tickets
    const ticketQuery: CubeQuery = {
      dimensions: [
        'Tickets.id',
        'Tickets.ticketNumber',
        'Tickets.titulo',
        'Tickets.tipoIncidencia',
        'Tickets.contactName',
      ],
      filters: [
        {
          member: 'Tickets.titulo',
          operator: 'contains',
          values: [cleanSearch],
        },
      ],
      limit: 5,
    };
    this.securityService.applySecurityFilters(ticketQuery, userId, userRole);
    queries.push(ticketQuery);

    return queries;
  }

  /**
   * Realiza una búsqueda transversal en la base de datos (fallback / fuzzy / multi-token)
   * para manejar errores ortográficos o términos divididos (ej. "Juan Pérez").
   */
  async fallbackFuzzyEntitySearch(
    searchTerm: string,
    userRole: string,
    userId: string,
  ): Promise<EntityMatchItem[]> {
    const rawTerms = searchTerm.trim().slice(0, 200).split(/\s+/).filter(t => t.length >= 2);
    if (rawTerms.length === 0) return [];

    const normTerms = rawTerms.map(t => normalizeText(t)).filter(t => t.length >= 2);
    const searchTermsToUse = normTerms.length > 0 ? normTerms : rawTerms;

    const rawSchema = TenantContextService.getTenantSchema() || 'public';
    const tenantSchema =
      rawSchema === 'public' || TenantContextService.validateSchemaName(rawSchema)
        ? rawSchema
        : 'public';
    const isExec = this.securityService.isExecutive(userRole);
    const matches: EntityMatchItem[] = [];
    const trCol = PG_TRANSLATE_EXPRESSION;

    try {
      // 1. Buscar en Clientes (nombre, apellido, correo, empresa) con inmunidad a acentos
      const clientConditions = searchTermsToUse.map((_, i) =>
        `(${trCol('nombre')} ILIKE $${i + 1} OR ${trCol('apellido')} ILIKE $${i + 1} OR correo ILIKE $${i + 1} OR ${trCol('empresa')} ILIKE $${i + 1})`
      ).join(' AND ');
      const clientParams = searchTermsToUse.map(t => `%${t}%`);
      const clientQuery = `
        SELECT id, nombre, apellido, correo, telefono, empresa, category, estatus
        FROM "${tenantSchema}".clients
        WHERE ${clientConditions}
        LIMIT 5;
      `;
      const clients = await this.dataSource.query(clientQuery, clientParams).catch(() => []);
      for (const c of clients) {
        matches.push({
          entityType: 'Cliente',
          id: c.id,
          title: `${c.nombre || ''} ${c.apellido || ''}`.trim() || 'Cliente sin nombre',
          subtitle: c.empresa ? `Empresa: ${c.empresa} | Correo: ${c.correo || 'N/A'}` : `Correo: ${c.correo || 'N/A'}`,
          details: {
            correo: c.correo,
            telefono: c.telefono,
            categoria: c.category,
            estatus: c.estatus ? 'Activo' : 'Inactivo',
          },
          raw: {
            'Clientes.id': c.id,
            'Clientes.nombre': c.nombre,
            'Clientes.apellido': c.apellido,
            'Clientes.correo': c.correo,
            'Clientes.telefono': c.telefono,
            'Clientes.category': c.category,
            'Clientes.estatus': c.estatus,
          },
        });
      }

      // 2. Buscar en Empresas (nombre, correo, telefono, website) con inmunidad a acentos
      const compConditions = searchTermsToUse.map((_, i) =>
        `(${trCol('nombre')} ILIKE $${i + 1} OR correo ILIKE $${i + 1} OR telefono ILIKE $${i + 1} OR website ILIKE $${i + 1})`
      ).join(' AND ');
      const compParams = searchTermsToUse.map(t => `%${t}%`);
      const compQuery = `
        SELECT id, nombre, correo, telefono, website, direccion, estatus
        FROM "${tenantSchema}".companies
        WHERE ${compConditions}
        LIMIT 5;
      `;
      const companies = await this.dataSource.query(compQuery, compParams).catch(() => []);
      for (const comp of companies) {
        matches.push({
          entityType: 'Empresa',
          id: comp.id,
          title: comp.nombre || 'Empresa sin nombre',
          subtitle: `Correo: ${comp.correo || 'N/A'} | Teléfono: ${comp.telefono || 'N/A'}${comp.website ? ` | Web: ${comp.website}` : ''}`,
          details: {
            correo: comp.correo,
            telefono: comp.telefono,
            website: comp.website,
            direccion: comp.direccion,
            estatus: comp.estatus ? 'Activo' : 'Inactivo',
          },
          raw: {
            'Empresas.id': comp.id,
            'Empresas.nombre': comp.nombre,
            'Empresas.correo': comp.correo,
            'Empresas.telefono': comp.telefono,
            'Empresas.website': comp.website,
            'Empresas.direccion': comp.direccion,
            'Empresas.estatus': comp.estatus,
          },
        });
      }

      // 3. Buscar en Productos (nombre, descripcion) con inmunidad a acentos
      const prodConditions = searchTermsToUse.map((_, i) =>
        `(${trCol('nombre')} ILIKE $${i + 1} OR ${trCol('descripcion')} ILIKE $${i + 1})`
      ).join(' AND ');
      const prodParams = searchTermsToUse.map(t => `%${t}%`);
      const prodQuery = `
        SELECT id, nombre, descripcion, "precioBase", "unidadMedida", status
        FROM "${tenantSchema}".products
        WHERE ${prodConditions}
        LIMIT 5;
      `;
      const products = await this.dataSource.query(prodQuery, prodParams).catch(() => []);
      for (const p of products) {
        matches.push({
          entityType: 'Producto',
          id: p.id,
          title: p.nombre,
          subtitle: `Precio: $${Number(p.precioBase || 0).toLocaleString('es-MX')} MXN por ${p.unidadMedida || 'Pieza'}`,
          details: {
            precioBase: p.precioBase,
            unidadMedida: p.unidadMedida,
            descripcion: p.descripcion,
            status: p.status,
          },
          raw: {
            'Productos.id': p.id,
            'Productos.nombre': p.nombre,
            'Productos.descripcion': p.descripcion,
            'Productos.precioBase': p.precioBase,
            'Productos.unidadMedida': p.unidadMedida,
            'Productos.status': p.status,
          },
        });
      }

      // 4. Buscar en Usuarios (Solo SuperAdmin y Admin)
      if (!isExec) {
        const userConditions = searchTermsToUse.map((_, i) =>
          `(${trCol('username')} ILIKE $${i + 1} OR email ILIKE $${i + 1})`
        ).join(' AND ');
        const userParams = searchTermsToUse.map(t => `%${t}%`);
        const userQuery = `
          SELECT id, username, email, role, "isActive"
          FROM "${tenantSchema}".users
          WHERE (${userConditions}) AND "isActive" = true AND LOWER(role::text) != 'superadmin'
          LIMIT 5;
        `;
        const users = await this.dataSource.query(userQuery, userParams).catch(() => []);
        for (const u of users) {
          matches.push({
            entityType: 'Usuario',
            id: u.id,
            title: u.username,
            subtitle: `Rol: ${u.role} | Email: ${u.email}`,
            details: {
              email: u.email,
              role: u.role,
              activo: u.isActive,
            },
            raw: {
              'Usuarios.id': u.id,
              'Usuarios.username': u.username,
              'Usuarios.correo': u.email,
              'Usuarios.role': u.role,
              'Usuarios.status': u.isActive,
            },
          });
        }
      }

      const domainFillerStopwords = new Set([
        'oportunidad', 'oportunidades', 'proyecto', 'proyectos', 'cotizacion', 'cotizaciones',
        'ticket', 'tickets', 'incidencia', 'incidencias', 'folio',
        'monto', 'total', 'valor', 'etapa', 'fase', 'estado',
        'en', 'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'con', 'por', 'para',
        'cuanto', 'cuantos', 'cuantas', 'cual', 'cuales',
      ]);

      // 5. Buscar en Oportunidades con inmunidad a acentos (usando columnas reales snake_case y etapa)
      const oppFilteredTerms = searchTermsToUse.filter(t => !domainFillerStopwords.has(t));
      const effectiveOppTerms = oppFilteredTerms.length > 0 ? oppFilteredTerms : searchTermsToUse;
      const oppConditions = effectiveOppTerms
        .map(
          (_, i) =>
            `(${trCol('o.nombre_proyecto')} ILIKE $${i + 1} OR ${trCol("COALESCE(o.empresa, '')")} ILIKE $${i + 1} OR ${trCol("COALESCE(s.strname, '')")} ILIKE $${i + 1})`,
        )
        .join(' AND ');
      const oppParams: any[] = effectiveOppTerms.map(t => `%${t}%`);
      let oppQuery = `
        SELECT o.id, o.nombre_proyecto AS "nombreProyecto", o.empresa, o.monto_total AS "montoTotal",
               o.moneda, o.cliente_id AS "clienteId", o.ejecutivo_id AS "ejecutivoId", s.strname AS "etapaNombre"
        FROM "${tenantSchema}".opportunities o
        LEFT JOIN "${tenantSchema}".tblstagescatalog s ON o.stage_id = s.id
        WHERE COALESCE(o.archived, false) = false AND ${oppConditions}
      `;
      if (isExec && userId) {
        oppParams.push(userId);
        oppQuery += ` AND o.ejecutivo_id = $${oppParams.length}`;
      }
      oppQuery += ` LIMIT 10;`;

      const opportunities = await this.dataSource.query(oppQuery, oppParams).catch(() => []);
      for (const o of opportunities) {
        matches.push({
          entityType: 'Oportunidad',
          id: o.id,
          title: o.nombreProyecto,
          subtitle: `Monto: $${Number(o.montoTotal || 0).toLocaleString('es-MX')} ${o.moneda || 'MXN'}${o.etapaNombre ? ` | Etapa: ${o.etapaNombre}` : ''}`,
          details: {
            montoTotal: o.montoTotal,
            moneda: o.moneda,
            etapa: o.etapaNombre,
          },
          raw: {
            'Oportunidades.id': o.id,
            'Oportunidades.nombreProyecto': o.nombreProyecto,
            'Oportunidades.cuentaOCliente': o.empresa || undefined,
            'Oportunidades.montoTotal': o.montoTotal,
            'Oportunidades.moneda': o.moneda,
            'Etapas.nombre': o.etapaNombre || undefined,
          },
        });
      }

      // 6. Buscar en Tickets con inmunidad a acentos (usando columnas reales snake_case)
      const ticketFilteredTerms = searchTermsToUse.filter(t => !domainFillerStopwords.has(t));
      const effectiveTicketTerms = ticketFilteredTerms.length > 0 ? ticketFilteredTerms : searchTermsToUse;
      const ticketConditions = effectiveTicketTerms
        .map(
          (_, i) =>
            `(${trCol('t.strtitle')} ILIKE $${i + 1} OR ${trCol('COALESCE(t."contactName", \'\')')} ILIKE $${i + 1} OR ${trCol("COALESCE(ts.strname, '')")} ILIKE $${i + 1})`,
        )
        .join(' AND ');
      const ticketParams: any[] = effectiveTicketTerms.map(t => `%${t}%`);
      let ticketQuery = `
        SELECT t.id, t.ticket_number AS "ticketNumber", t.strtitle AS titulo,
               t.tipo_incidencia AS "tipoIncidencia", t."contactName", t.responsable_id AS "responsableId",
               ts.strname AS "etapaNombre"
        FROM "${tenantSchema}".tickets t
        LEFT JOIN "${tenantSchema}".ticket_stages ts ON t.stage_id = ts.id
        WHERE COALESCE(t.archived, false) = false AND ${ticketConditions}
      `;
      if (isExec && userId) {
        ticketParams.push(userId);
        ticketQuery += ` AND t.responsable_id = $${ticketParams.length}`;
      }
      ticketQuery += ` LIMIT 10;`;

      const tickets = await this.dataSource.query(ticketQuery, ticketParams).catch(() => []);
      for (const t of tickets) {
        matches.push({
          entityType: 'Ticket',
          id: t.id,
          title: `Folio #${t.ticketNumber}: ${t.titulo}`,
          subtitle: `Incidencia: ${t.tipoIncidencia || 'General'} | Contacto: ${t.contactName || 'N/A'}`,
          details: {
            ticketNumber: t.ticketNumber,
            tipoIncidencia: t.tipoIncidencia,
            contactName: t.contactName,
          },
          raw: {
            'Tickets.id': t.id,
            'Tickets.ticketNumber': t.ticketNumber,
            'Tickets.titulo': t.titulo,
            'Tickets.tipoIncidencia': t.tipoIncidencia,
            'Tickets.contactName': t.contactName,
            'EtapasTicket.nombre': t.etapaNombre || undefined,
          },
        });
      }

    } catch (err: any) {
      this.logger.warn(`[EntityMatcher - Fuzzy Fallback] Error en búsqueda transversal: ${err.message}`);
    }

    // 7. Ordenar todos los matches por relevancia semántica respecto a searchTerm (preservando todos los resultados)
    if (matches.length > 1) {
      const scoredMatches = rankEntitiesByRelevance(
        matches,
        searchTerm,
        (m: EntityMatchItem) => [
          m.title,
          m.subtitle || '',
          String(m.raw?.['Empresas.nombre'] || m.raw?.['Clientes.nombre'] || m.raw?.['Productos.nombre'] || ''),
        ],
      );
      const scoreMap = new Map<string, number>();
      scoredMatches.forEach(s => scoreMap.set(s.item.id, s.score));
      matches.sort((a, b) => (scoreMap.get(b.id) || 0) - (scoreMap.get(a.id) || 0));
    }

    return matches;
  }

  /**
   * Transforma los resultados crudos de Cube.dev a items tipados `EntityMatchItem`.
   */
  mapCubeRowsToMatchItems(cubeRows: any[]): EntityMatchItem[] {
    const items: EntityMatchItem[] = [];

    for (const row of cubeRows) {
      if (row['Clientes.id'] || row['Clientes.nombre']) {
        items.push({
          entityType: 'Cliente',
          id: row['Clientes.id'] || row['Clientes.nombre'],
          title: `${row['Clientes.nombre'] || ''} ${row['Clientes.apellido'] || ''}`.trim() || 'Cliente',
          subtitle: `Correo: ${row['Clientes.correo'] || 'N/A'} | Teléfono: ${row['Clientes.telefono'] || 'N/A'}`,
          raw: row,
        });
      } else if (row['Empresas.id'] || row['Empresas.nombre']) {
        items.push({
          entityType: 'Empresa',
          id: row['Empresas.id'] || row['Empresas.nombre'],
          title: row['Empresas.nombre'] || 'Empresa',
          subtitle: `Correo: ${row['Empresas.correo'] || 'N/A'} | Teléfono: ${row['Empresas.telefono'] || 'N/A'}${row['Empresas.website'] ? ` | Web: ${row['Empresas.website']}` : ''}`,
          details: {
            correo: row['Empresas.correo'],
            telefono: row['Empresas.telefono'],
            website: row['Empresas.website'],
            direccion: row['Empresas.direccion'],
            estatus: row['Empresas.estatus'],
          },
          raw: row,
        });
      } else if (row['Productos.id'] || row['Productos.nombre']) {
        items.push({
          entityType: 'Producto',
          id: row['Productos.id'] || row['Productos.nombre'],
          title: row['Productos.nombre'] || 'Producto',
          subtitle: `Precio: $${Number(row['Productos.precioBase'] || 0).toLocaleString('es-MX')} por ${row['Productos.unidadMedida'] || 'Pieza'}`,
          raw: row,
        });
      } else if (row['Usuarios.id'] || row['Usuarios.username']) {
        items.push({
          entityType: 'Usuario',
          id: row['Usuarios.id'] || row['Usuarios.username'],
          title: row['Usuarios.username'] || 'Usuario',
          subtitle: `Rol: ${row['Usuarios.role'] || 'N/A'} | Correo: ${row['Usuarios.correo'] || 'N/A'}`,
          raw: row,
        });
      } else if (row['Oportunidades.id'] || row['Oportunidades.nombreProyecto']) {
        const cuentaOCliente = row['Oportunidades.cuentaOCliente'] ? ` | Cuenta: ${row['Oportunidades.cuentaOCliente']}` : '';
        items.push({
          entityType: 'Oportunidad',
          id: row['Oportunidades.id'] || row['Oportunidades.nombreProyecto'],
          title: row['Oportunidades.nombreProyecto'] || 'Oportunidad',
          subtitle: `Monto: $${Number(row['Oportunidades.montoTotal'] || 0).toLocaleString('es-MX')} ${row['Oportunidades.moneda'] || 'MXN'}${cuentaOCliente}`,
          raw: row,
        });
      } else if (row['Tickets.id'] || row['Tickets.titulo']) {
        items.push({
          entityType: 'Ticket',
          id: row['Tickets.id'] || row['Tickets.titulo'],
          title: `Folio #${row['Tickets.ticketNumber'] || row['Tickets.id']}: ${row['Tickets.titulo'] || 'Ticket'}`,
          subtitle: `Incidencia: ${row['Tickets.tipoIncidencia'] || 'General'}`,
          raw: row,
        });
      }
    }

    return items;
  }
}

