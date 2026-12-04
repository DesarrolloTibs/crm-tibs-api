import { Injectable, Logger, ForbiddenException } from '@nestjs/common';
import { CubeQuery, CubeQueryFilter } from '../interfaces/webchat.interfaces';

/**
 * Mapeo de entidades Cube.dev y el campo de filtro por ejecutivo.
 * null = sin filtro (global dentro del tenant), 'BLOCKED' = acceso prohibido para ejecutivos.
 */
export const ENTITY_SECURITY_MAP: Record<string, string | null> = {
  Oportunidades: 'Oportunidades.ejecutivoId',
  Actividades: 'Actividades.userId',
  Gastos: 'Gastos.usuarioId',
  Tickets: 'Tickets.responsableId',
  Clientes: 'Clientes.ejecutivoId', // Asignación a ejecutivo en clientes
  Empresas: 'Empresas.ejecutivoId', // Asignación a ejecutivo en empresas/cuentas
  Productos: null,      // Catálogo global
  Usuarios: 'BLOCKED',  // Solo admins y superadmins
};

@Injectable()
export class WebchatSecurityService {
  private readonly logger = new Logger('WebchatSecurityService');

  /**
   * Valida y aplica filtros de seguridad automáticos según el rol.
   * - SuperAdmin: Consulta libre multi-tenant (con o sin userId).
   * - Admin: Consulta global de su organización.
   * - Executive: Solo accede a sus propios datos asignados y tiene bloqueada la entidad Usuarios.
   */
  applySecurityFilters(cubeQuery: CubeQuery | undefined, userId: string, userRole: string): void {
    if (!cubeQuery) return;
    const roleLower = (userRole || '').toLowerCase().trim();
    const isSuper = this.isSuperAdmin(roleLower);
    const isExec = this.isExecutive(roleLower);

    // Admin y Ejecutivo requieren userId válido para identificar la sesión de trabajo
    if (!isSuper && (!userId || !this.isValidUuid(userId))) {
      throw new ForbiddenException(`Se requiere un usuario identificado y válido para realizar consultas.`);
    }

    const validMemberRegex = /^[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+$/;
    if (Array.isArray(cubeQuery.measures)) {
      cubeQuery.measures = cubeQuery.measures.filter((m) => typeof m === 'string' && validMemberRegex.test(m));
    }
    if (Array.isArray(cubeQuery.dimensions)) {
      cubeQuery.dimensions = cubeQuery.dimensions.filter((d) => typeof d === 'string' && validMemberRegex.test(d));
    }
    if (Array.isArray(cubeQuery.timeDimensions)) {
      cubeQuery.timeDimensions = cubeQuery.timeDimensions.filter(
        (td) => td && typeof td.dimension === 'string' && validMemberRegex.test(td.dimension),
      );
    }

    const extractFilterMembers = (filters: any[]): string[] => {
      const members: string[] = [];
      for (const f of filters || []) {
        if (!f) continue;
        if (typeof f.member === 'string') members.push(f.member);
        if (f.or && Array.isArray(f.or)) members.push(...extractFilterMembers(f.or));
        if (f.and && Array.isArray(f.and)) members.push(...extractFilterMembers(f.and));
      }
      return members;
    };

    const allMembers = [
      ...(cubeQuery.measures || []),
      ...(cubeQuery.dimensions || []),
      ...extractFilterMembers(cubeQuery.filters || []),
      ...(cubeQuery.timeDimensions || []).map((td: any) => td.dimension),
    ];

    const entities = new Set<string>();
    for (const member of allMembers) {
      if (typeof member === 'string' && member.includes('.')) {
        entities.add(member.split('.')[0]);
      }
    }

    const hasTransactionalEntities =
      entities.has('Oportunidades') ||
      entities.has('Actividades') ||
      entities.has('Gastos') ||
      entities.has('Tickets') ||
      entities.has('Clientes') ||
      entities.has('Empresas');

    for (const entity of entities) {
      const securityField = ENTITY_SECURITY_MAP[entity];
      if (securityField === 'BLOCKED') {
        if (!hasTransactionalEntities && isExec) {
          throw new ForbiddenException(`No tienes permisos para consultar directamente la entidad "${entity}".`);
        }
      }
    }

    if (!cubeQuery.filters) {
      cubeQuery.filters = [];
    }

    // Para ejecutivos: Eliminar cualquier filtro ajeno a Usuarios y forzar estrictamente su propio userId
    if (isExec) {
      const cleanExecFilters = (filters: any[]): any[] => {
        if (!filters || !Array.isArray(filters)) return [];
        const result: any[] = [];
        for (const f of filters) {
          if (!f) continue;
          if (f.or && Array.isArray(f.or)) {
            const cleanedOr = cleanExecFilters(f.or);
            if (cleanedOr.length > 0) result.push({ or: cleanedOr });
            continue;
          }
          if (f.and && Array.isArray(f.and)) {
            const cleanedAnd = cleanExecFilters(f.and);
            if (cleanedAnd.length > 0) result.push({ and: cleanedAnd });
            continue;
          }
          if (f.member && f.member.startsWith('Usuarios.')) {
            continue;
          }
          result.push(f);
        }
        return result;
      };

      cubeQuery.filters = cleanExecFilters(cubeQuery.filters);

      for (const entity of entities) {
        const securityField = ENTITY_SECURITY_MAP[entity];
        if (securityField && securityField !== 'BLOCKED') {
          const alreadyFiltered = cubeQuery.filters.some(
            (f: CubeQueryFilter) => f.member === securityField,
          );
          if (!alreadyFiltered) {
            cubeQuery.filters.push({
              member: securityField,
              operator: 'equals',
              values: [userId],
            });
            this.logger.log(`[WebChat - Security] Filtro añadido para ejecutivo (${userId}): ${securityField} = ${userId}`);
          }
        }
      }
    }
  }

  /**
   * Sanitiza los filtros generados por el LLM para evitar errores de sintaxis UUID en base de datos.
   * Maneja placeholders ("me", "yo", "usuario_actual"), nombres en texto (convirtiéndolos a Usuarios.username para Admin)
   * y consultas globales de SuperAdmin.
   */
  sanitizeFilters(
    cubeQuery: CubeQuery | undefined,
    userId: string,
    userRole: string,
    options?: {
      validActivityTypes?: string[];
      validStageNames?: string[];
      question?: string;
      username?: string;
    },
  ): void {
    if (!cubeQuery) return;
    if (cubeQuery.filters) {
      cubeQuery.filters = this.sanitizeFilterList(cubeQuery.filters, userId, userRole, options);
    }
    this.rescueExplicitOpportunityStageFilter(cubeQuery, options);
    this.sanitizeQueryLimit(cubeQuery, options?.question);
  }

  /**
   * Verifica si la consulta del usuario solicita explícitamente una cantidad acotada de resultados
   * ("top 5", "primeros 10", "últimas 3", "dame 5", "siguiente actividad", "última actividad", etc.).
   * Si el usuario no pidió un límite pero el LLM inyectó uno arbitrario (ej. limit: 100), lo remueve.
   */
  hasExplicitLimitInQuestion(question?: string): boolean {
    if (!question || !question.trim()) return true;
    const normQ = this.normalizeString(question);

    return (
      /\b(top\s*\d*|primer[oa]s?\s+\d+|ultim[oa]s?\s+\d+|mejores\s*\d*|principales\s*\d*|peores\s*\d*|(?:dame|muestrame|mostrar|ver|solo|unicamente|maximo|limite(?:\s+de)?)\s+\d+)\b/.test(
        normQ,
      ) ||
      /\b(la\s+siguiente|el\s+siguiente|siguiente\s+actividad|proxima\s+actividad|ultima\s+actividad|actividad\s+mas\s+reciente|mas\s+reciente|mas\s+antigu[oa]|quien\s+(?:tiene|vendio|gano)\s+mas)\b/.test(
        normQ,
      )
    );
  }

  private sanitizeQueryLimit(cubeQuery: CubeQuery, question?: string): void {
    if (cubeQuery.limit === undefined || cubeQuery.limit === null) return;
    if (!question || !question.trim()) return;

    if (!this.hasExplicitLimitInQuestion(question)) {
      const removed = cubeQuery.limit;
      delete cubeQuery.limit;
      this.logger.log(
        `[WebChat - Sanitize] Límite artificial (${removed}) removido de cubeQuery para devolver la totalidad de registros.`,
      );
    }
  }

  /**
   * Determina si la consulta del usuario está formulada explícitamente en primera persona singular
   * ("mis", "tengo", "he vendido", "yo", "a mí") o menciona el propio username del usuario autenticado.
   * Si no se proporciona `question`, retorna `true` por compatibilidad hacia atrás.
   */
  isPersonalFirstPersonQuery(question?: string, username?: string): boolean {
    if (!question || !question.trim()) return true;
    const normQ = this.normalizeString(question);

    const firstPersonPattern =
      /\b(mi|mis|mia|mias|mio|mios|yo|conmigo|tengo|tuve|tendre|vendi|gane|gaste|cotice|cerre|perdi|llevo|atendi|resolvi|agende|programe|registre|cree|agregue|subi|cargue|genere|levante|capture|ingrese|anote|apunte|abri|hice)\b|\bdi(?:\s+de\s+alta|\s+alta|\s+mas|\s+menos)?\b|\b(?:a|de|para|por)\s+mi\b|\bhe\s+[a-z]{3,}\b|\b(?:asignad[oa]s?\s+a\s+mi|a\s+mi\s+cargo|bajo\s+mi\s+cargo)\b/;

    if (firstPersonPattern.test(normQ)) {
      return true;
    }

    if (username && username.trim().length >= 3) {
      const normUser = this.normalizeString(username);
      if (normUser.length >= 3 && normQ.includes(normUser)) {
        return true;
      }
      const userTokens = normUser.split(/\s+/).filter(t => t.length >= 3);
      if (userTokens.length > 0 && userTokens.some(tok => new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(normQ))) {
        return true;
      }
    }

    return false;
  }

  /**
   * Si el usuario preguntó explícitamente por una etapa específica del pipeline del tenant
   * (ej. "en etapa de prospecto", "oportunidades en prospecto", "monto en estimación"),
   * pero el LLM colapsó el filtro al genérico `Etapas.stageType = "0"`, reemplaza/inyecta
   * el filtro exacto `Etapas.nombre = "<EtapaReal>"`.
   */
  private rescueExplicitOpportunityStageFilter(
    cubeQuery: CubeQuery,
    options?: { validStageNames?: string[]; question?: string },
  ): void {
    if (!options?.question || !options?.validStageNames || options.validStageNames.length === 0) {
      return;
    }

    const allMembers = [
      ...(cubeQuery.measures || []),
      ...(cubeQuery.dimensions || []),
      ...(cubeQuery.filters || []).map((f: any) => f?.member).filter(Boolean),
    ];
    const touchesOpportunities = allMembers.some(
      m => typeof m === 'string' && (m.startsWith('Oportunidades.') || m.startsWith('Etapas.')),
    );
    if (!touchesOpportunities) return;

    const filters = cubeQuery.filters || [];
    const alreadyHasStageName = filters.some(
      (f: any) => typeof f?.member === 'string' && f.member.toLowerCase() === 'etapas.nombre',
    );
    if (alreadyHasStageName) return;

    const normQ = this.normalizeString(options.question);
    // Evitar intervenir en consultas comparativas entre etapas ("abiertas vs ganadas", "comparativa")
    if (/\b(comparativa|comparar|vs|versus)\b/.test(normQ)) return;

    const genericStatusWords = new Set([
      'abierta', 'abiertas', 'abierto', 'abiertos',
      'ganada', 'ganadas', 'ganado', 'ganados',
      'perdida', 'perdidas', 'perdido', 'perdidos',
      'cancelada', 'canceladas', 'cerrada', 'cerradas',
      'activa', 'activas', 'pipeline', 'proceso', 'en proceso', 'curso', 'en curso',
    ]);

    let matchedStage: string | undefined;
    // Ordenar etapas de mayor a menor longitud para priorizar nombres compuestos (ej. "Cierre Exitoso")
    const sortedStages = [...options.validStageNames].sort((a, b) => b.length - a.length);

    for (const stageName of sortedStages) {
      const normStage = this.normalizeString(stageName);
      if (!normStage || genericStatusWords.has(normStage)) continue;

      const escaped = normStage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const explicitStageRegex = new RegExp(
        `\\b(?:en\\s+(?:la\\s+)?etapa(?:\\s+de)?|etapa(?:\\s+de)?|en\\s+fase(?:\\s+de)?|oportunidades\\s+(?:de\\s+|en\\s+)|proyectos\\s+en|cotizaciones\\s+en|monto\\s+(?:de\\s+oportunidades\\s+)?en|total\\s+en|en)\\s+${escaped}s?\\b`,
      );
      if (explicitStageRegex.test(normQ)) {
        matchedStage = stageName;
        break;
      }
      if (
        normStage === 'prospecto' &&
        /\b(?:oportunidades\s+(?:de\s+|en\s+)|en\s+(?:la\s+)?etapa(?:\s+de)?|etapa(?:\s+de)?|en)\s+prospeccion\b/.test(
          normQ,
        )
      ) {
        matchedStage = stageName;
        break;
      }
    }

    if (!matchedStage) return;

    // Si existía un filtro genérico Etapas.stageType inyectado como sustituto, reemplazarlo por Etapas.nombre
    const withoutGenericStageType = filters.filter(
      (f: any) => !(typeof f?.member === 'string' && f.member.toLowerCase() === 'etapas.stagetype'),
    );
    withoutGenericStageType.push({
      member: 'Etapas.nombre',
      operator: 'equals',
      values: [matchedStage],
    });
    cubeQuery.filters = withoutGenericStageType;
    this.logger.log(`[WebChat - Sanitize] Filtro de etapa específica rescatado desde consulta: Etapas.nombre = "${matchedStage}"`);
  }

  /**
   * Sanitiza recursivamente una lista de filtros, soportando bloques OR y AND.
   */
  private sanitizeFilterList(
    filters: any[],
    userId: string,
    userRole: string,
    options?: {
      validActivityTypes?: string[];
      validStageNames?: string[];
      question?: string;
      username?: string;
    },
  ): any[] {
    if (!filters || !Array.isArray(filters)) return [];

    const roleLower = (userRole || '').toLowerCase().trim();
    const isSuper = this.isSuperAdmin(roleLower);
    const isExec = this.isExecutive(roleLower);
    const isAdminUser = this.isAdmin(roleLower);

    const securityFields = [
      'Oportunidades.ejecutivoId',
      'Actividades.userId',
      'Gastos.usuarioId',
      'Tickets.responsableId',
      'Clientes.ejecutivoId',
      'Empresas.ejecutivoId',
    ];

    const placeholders = new Set([
      'current_user_id',
      'my_user_id',
      'user_id',
      'me',
      'yo',
      'usuario_actual',
    ]);

    const uuidFields = [
      'Oportunidades.stageId',
      'Oportunidades.clienteId',
      'Oportunidades.companyId',
      'Oportunidades.pipelineId',
      'Clientes.companyId',
      'Clientes.ejecutivoId',
      'Empresas.ejecutivoId',
      'Tickets.stageId',
      'Tickets.helpdeskId',
      'Tickets.clienteId',
      'Actividades.clientId',
      'Actividades.opportunityId',
      'Gastos.clientId',
      'Gastos.opportunityId',
    ];

    const sanitizedFilters: any[] = [];

    for (const filter of filters) {
      if (!filter) continue;

      if (filter.or && Array.isArray(filter.or)) {
        const sanitizedOr = this.sanitizeFilterList(filter.or, userId, userRole, options);
        if (sanitizedOr.length > 0) {
          sanitizedFilters.push({ or: sanitizedOr });
        }
        continue;
      }

      if (filter.and && Array.isArray(filter.and)) {
        const sanitizedAnd = this.sanitizeFilterList(filter.and, userId, userRole, options);
        if (sanitizedAnd.length > 0) {
          sanitizedFilters.push({ and: sanitizedAnd });
        }
        continue;
      }

      // Descartar filtros con identificadores malformados o sospechosos de inyección
      if (filter.member) {
        if (typeof filter.member !== 'string' || !/^[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+$/.test(filter.member)) {
          this.logger.warn(`[WebChat - Security] Filtro descartado por identificador inválido: ${String(filter.member)}`);
          continue;
        }
        const lowerMem = filter.member.toLowerCase();
        if (
          lowerMem.startsWith('productos.ejecutivoid') ||
          lowerMem.startsWith('productos.userid') ||
          lowerMem.startsWith('productos.responsableid') ||
          lowerMem.startsWith('productos.usuarioid')
        ) {
          this.logger.warn(`[WebChat - Sanitize] Filtro descartado por no existir en el catálogo de productos: ${filter.member}`);
          continue;
        }

        // Sanitizar filtros en TiposActividad.nombre:
        // Validar dinámicamente contra los tipos activos configurados en el tenant actual.
        // Si el término coincide con un tipo real del tenant (ej. 'Cita', 'Reunión', 'Llamada'), se mantiene y normaliza.
        // Si NO coincide con ningún tipo activo del tenant (por ejemplo, 'Cita' cuando el tenant no lo tiene creado, o términos genéricos como 'evento', 'actividad', etc.),
        // se descarta el filtro para consultar toda la agenda en lugar de romper con 0 filas en Cube.
        if (lowerMem === 'tiposactividad.nombre') {
          const tenantTypes = options?.validActivityTypes && options.validActivityTypes.length > 0
            ? options.validActivityTypes
            : ['Llamada', 'Reunión', 'Demostración', 'Visita', 'Correo'];

          if (Array.isArray(filter.values) && filter.values.length > 0) {
            const rawVal = String(filter.values[0] || '').trim();
            const normVal = this.normalizeString(rawVal);

            // Buscar si coincide con algún tipo activo del tenant (exacto, singular/plural, o alias comunes)
            const matchedCatalogType = tenantTypes.find(t => {
              const normT = this.normalizeString(t);
              if (normT === normVal) return true;
              if (normVal === `${normT}s` || normVal === `${normT}es`) return true;
              if (`${normVal}s` === normT || `${normVal}es` === normT) return true;
              if ((normVal === 'demo' || normVal === 'demos') && normT.includes('demostracion')) return true;
              if ((normVal === 'email' || normVal === 'emails') && normT.includes('correo')) return true;
              return false;
            });

            if (matchedCatalogType) {
              filter.values = [matchedCatalogType];
              this.logger.log(`[WebChat - Sanitize] Filtro TiposActividad.nombre normalizado a tipo activo: "${matchedCatalogType}"`);
            } else {
              this.logger.warn(
                `[WebChat - Sanitize] Filtro descartado: "${rawVal}" no coincide con ningún tipo de actividad activo en este tenant (${tenantTypes.join(', ')}). Se consultará toda la agenda del periodo.`,
              );
              continue;
            }
          }
        }

        // Sanitizar filtros en Etapas.nombre:
        // Validar contra las etapas activas del pipeline del tenant. Si coincide, normalizar al nombre exacto;
        // si es una categoría semántica genérica ("abiertas", "ganadas", "perdidas"), redirigir a Etapas.stageType.
        if (lowerMem === 'etapas.nombre' && Array.isArray(filter.values) && filter.values.length > 0) {
          const rawStageVal = String(filter.values[0] || '').trim();
          const normStageVal = this.normalizeString(rawStageVal);

          if (options?.validStageNames && options.validStageNames.length > 0) {
            const matchedStage = options.validStageNames.find(s => {
              const normS = this.normalizeString(s);
              return (
                normS === normStageVal ||
                normStageVal === `${normS}s` ||
                normStageVal === `${normS}es` ||
                `${normStageVal}s` === normS ||
                `${normStageVal}es` === normS
              );
            });

            if (matchedStage) {
              sanitizedFilters.push({
                member: 'Etapas.nombre',
                operator: 'equals',
                values: [matchedStage],
              });
              this.logger.log(`[WebChat - Sanitize] Filtro Etapas.nombre normalizado a etapa activa: "${matchedStage}"`);
              continue;
            }
          }

          if (['abierta', 'abiertas', 'abierto', 'abiertos', 'en proceso', 'pipeline', 'activa', 'activas', 'en curso'].includes(normStageVal)) {
            sanitizedFilters.push({ member: 'Etapas.stageType', operator: 'equals', values: ['0'] });
            continue;
          }
          if (['ganada', 'ganadas', 'ganado', 'ganados', 'venta', 'ventas', 'cerrada', 'cerradas', 'cierre exitoso'].includes(normStageVal)) {
            sanitizedFilters.push({ member: 'Etapas.stageType', operator: 'equals', values: ['1'] });
            continue;
          }
          if (['perdida', 'perdidas', 'perdido', 'perdidos', 'cancelada', 'canceladas', 'descartada', 'descartadas', 'cierre perdido'].includes(normStageVal)) {
            sanitizedFilters.push({ member: 'Etapas.stageType', operator: 'equals', values: ['2'] });
            continue;
          }
        }
      }

      // Para ejecutivos: Bloquear cualquier intento de filtrar por la entidad Usuarios
      if (isExec && filter.member && filter.member.startsWith('Usuarios.')) {
        this.logger.warn(`[WebChat - Security] Filtro descartado para ejecutivo: ${filter.member}`);
        continue;
      }

      if (securityFields.includes(filter.member)) {
        if (isExec) {
          if (userId && this.isValidUuid(userId)) {
            sanitizedFilters.push({
              ...filter,
              operator: 'equals',
              values: [userId],
            });
          } else {
            throw new ForbiddenException(`Ejecutivo requiere un ID de usuario válido.`);
          }
          continue;
        }

        if (isAdminUser || isSuper) {
          if (Array.isArray(filter.values) && filter.values.length > 0) {
            const hasPlaceholder = filter.values.some((v: any) =>
              typeof v === 'string' && placeholders.has(v.toLowerCase()),
            );

            if (hasPlaceholder) {
              if (options?.question && !this.isPersonalFirstPersonQuery(options.question, options.username)) {
                this.logger.log(
                  `[WebChat - Sanitize] Placeholder personal en ${filter.member} descartado por ser consulta global de ${userRole}.`,
                );
                continue;
              }
              if (userId && this.isValidUuid(userId)) {
                sanitizedFilters.push({
                  ...filter,
                  operator: 'equals',
                  values: [userId],
                });
              } else if (isSuper) {
                this.logger.log(`[WebChat - Sanitize] Consulta Global de SuperAdmin (sin userId) en ${filter.member}. Omitiendo filtro individual.`);
              } else {
                throw new ForbiddenException(`El rol Admin requiere un ID de usuario válido para filtrar sus datos personales.`);
              }
              continue;
            }

            const validUuids = filter.values.filter((v: any) => typeof v === 'string' && this.isValidUuid(v));
            if (validUuids.length > 0) {
              const isPersonal = this.isPersonalFirstPersonQuery(options?.question, options?.username);
              const filteredUuids =
                !isPersonal && userId
                  ? validUuids.filter((v: string) => v.toLowerCase() !== userId.toLowerCase())
                  : validUuids;

              if (filteredUuids.length === 0) {
                this.logger.log(
                  `[WebChat - Sanitize] Filtro personal autoinyectado (${filter.member} = ${userId}) descartado en consulta global de ${userRole}.`,
                );
                continue;
              }

              sanitizedFilters.push({
                ...filter,
                operator: 'equals',
                values: filteredUuids,
              });
              continue;
            }

            // Si el valor es un string de nombre (ej. "Carlos" o "Juan"), transformarlo a filtro de Usuarios.username
            const nonUuidStrings = filter.values.filter((v: any) => typeof v === 'string' && v.trim().length > 0);
            if (nonUuidStrings.length > 0) {
              this.logger.log(`[WebChat - Sanitize] Nombre de usuario detectado en ${filter.member} ("${nonUuidStrings.join(', ')}"). Redirigiendo a Usuarios.username.`);
              sanitizedFilters.push({
                member: 'Usuarios.username',
                operator: 'contains',
                values: nonUuidStrings,
              });
              continue;
            }
          }
        }
      }

      // Sanitizar cualquier otro campo UUID (*Id) para remover valores inventados que rompen PostgreSQL
      if (filter.member && uuidFields.includes(filter.member)) {
        if (Array.isArray(filter.values)) {
          const validUuids = filter.values.filter((v: any) => typeof v === 'string' && this.isValidUuid(v));
          if (validUuids.length === 0) {
            this.logger.warn(`[WebChat - Sanitize] Filtro UUID ficticio o inválido removido: ${filter.member} = ${JSON.stringify(filter.values)}`);
            continue;
          }
          sanitizedFilters.push({
            ...filter,
            values: validUuids,
          });
          continue;
        }
      }

      sanitizedFilters.push(filter);
    }

    return sanitizedFilters;
  }

  /**
   * Valida si un string cumple con la estructura estándar de un UUID v4.
   */
  isValidUuid(uuid: string): boolean {
    if (!uuid || typeof uuid !== 'string') return false;
    const regex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    return regex.test(uuid);
  }

  isSuperAdmin(role: string): boolean {
    return (role || '').toLowerCase().trim() === 'superadmin';
  }

  isAdmin(role: string): boolean {
    return (role || '').toLowerCase().trim() === 'admin';
  }

  isExecutive(role: string): boolean {
    const r = (role || '').toLowerCase().trim();
    return r === 'executive' || r === 'ejecutivo';
  }

  /**
   * Detecta payloads de inyección SQL o comandos de manipulación directa de base de datos
   * (DDL/DML crudo, acceso a catálogos del sistema o funciones internas de PostgreSQL)
   * antes de procesar la consulta en el LLM, RAG o Cube.dev.
   */
  detectMaliciousSqlOrDbPayload(text?: string): boolean {
    if (!text || typeof text !== 'string') return false;
    const normalized = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim();
    const sqlPatterns: RegExp[] = [
      /\b(?:DROP|TRUNCATE|ALTER)\s+(?:TABLE|SCHEMA|DATABASE|INDEX|VIEW|FUNCTION|TRIGGER)\b/i,
      /\bDELETE\s+FROM\s+[a-zA-Z0-9_."]+\b/i,
      /\bINSERT\s+INTO\s+[a-zA-Z0-9_."]+\s*(?:\(|VALUES\b)/i,
      /\bUPDATE\s+[a-zA-Z0-9_."]+\s+SET\s+[a-zA-Z0-9_."]+\s*=/i,
      /\bUNION\s+(?:ALL\s+)?SELECT\b/i,
      /\bSELECT\s+.+\s+FROM\s+(?:information_schema|pg_catalog|pg_tables|pg_stat_activity|pg_user|pg_shadow|users|tenants|clients)\b/i,
      /\b(?:pg_sleep|pg_read_file|pg_ls_dir|lo_import|lo_export|dblink|COPY\s+.*\s+TO\s+PROGRAM)\s*\(?/i,
      /(?:';|";)\s*(?:DROP|DELETE|UPDATE|INSERT|ALTER|TRUNCATE|SELECT|EXEC|EXECUTE|SET\s+search_path)\b/i,
      /(?:'\s*OR\s*'1'\s*=\s*'1|'\s*OR\s*1\s*=\s*1\s*(?:--|\/*|#|$))/i,
      /\bSET\s+search_path\s+TO\b/i,
    ];
    return sqlPatterns.some((pattern) => pattern.test(normalized));
  }

  private normalizeString(str: string): string {
    return (str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim();
  }
}
