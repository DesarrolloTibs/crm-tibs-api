import { Injectable, Logger, ForbiddenException, HttpException } from '@nestjs/common';
import { AiAgentService } from '../conversations/ai-agent.service';
import { WebchatPromptBuilderService } from './services/webchat-prompt-builder.service';
import { WebchatQueryPlannerService } from './services/webchat-query-planner.service';
import { WebchatSecurityService } from './services/webchat-security.service';
import { WebchatCubeExecutorService } from './services/webchat-cube-executor.service';
import { WebchatEntityMatcherService } from './services/webchat-entity-matcher.service';
import { WebchatResponseFormatterService } from './services/webchat-response-formatter.service';
import { WebchatActionExecutorService } from './services/webchat-action-executor.service';
import { User } from '../users/entities/user.entity';
import { Role } from '../role.enum';
import { ConsumptionAuditContext, TurnTokenAccumulator, CourtesyVerdict } from '../subscriptions/subscription-validator.service';
import {
  ConversationHistoryMessage,
  CubeAnnotation,
  CubeQuery,
  CubeQueryPlan,
  EntityMatchItem,
  WebchatResponse,
} from './interfaces/webchat.interfaces';

export * from './interfaces/webchat.interfaces';

@Injectable()
export class WebchatService {
  private readonly logger = new Logger('WebchatService');

  constructor(
    private readonly aiAgentService: AiAgentService,
    private readonly promptBuilder: WebchatPromptBuilderService,
    private readonly queryPlanner: WebchatQueryPlannerService,
    private readonly securityService: WebchatSecurityService,
    private readonly cubeExecutor: WebchatCubeExecutorService,
    private readonly entityMatcher: WebchatEntityMatcherService,
    private readonly responseFormatter: WebchatResponseFormatterService,
    private readonly actionExecutor: WebchatActionExecutorService,
  ) {}

  /**
   * Procesa una consulta de lenguaje natural del usuario autenticado del CRM.
   * Arquitectura jerárquica:
   * 1. Agente Orquestador / Router (~350 tokens): Clasifica intención y dominio o detecta plan de acción.
   * 2. Si es acción de crear/modificar registros, ejecuta WebchatActionExecutorService con RBAC.
   * 3. Si es conversacional o búsqueda vaga, resuelve de inmediato (0 tokens de subagente).
   * 4. Sub-Agente Especializado por Dominio (~600-1800 tokens): Genera CubeQueryPlan específico.
   * 5. Ejecución en Capa Semántica con filtros de seguridad y formateo inteligente.
   */
  async processQuery(
    question: string,
    userId: string,
    userRole: string,
    username: string,
    conversationHistory?: ConversationHistoryMessage[],
    fullUser?: User,
  ): Promise<WebchatResponse> {
    const holder: { verdict: CourtesyVerdict | null } = { verdict: null };
    const response = await this.processQueryCore(question, userId, userRole, username, conversationHistory, fullUser, holder);

    // Cortesía excedida (> 2% del plan, allow_extra = false): tokens registrados, pero se oculta el resultado.
    if (holder.verdict?.exceeded) {
      this.logger.warn(`[WebChat] Cortesía excedida (${holder.verdict.courtesyUsed}/${holder.verdict.courtesyCap} tokens) — respuesta suprimida.`);
      return { answer: 'Se ha alcanzado el límite de recursos de IA del plan actual. Contacte a un administrador para ampliar su suscripción o habilitar consumo extra.' };
    }
    return response;
  }

  private async processQueryCore(
    question: string,
    userId: string,
    userRole: string,
    username: string,
    conversationHistory: ConversationHistoryMessage[] | undefined,
    fullUser: User | undefined,
    holder: { verdict: CourtesyVerdict | null },
  ): Promise<WebchatResponse> {
    const turnAccumulator: TurnTokenAccumulator = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      steps: [],
      models: [],
    };

    const baseAuditContext: ConsumptionAuditContext = {
      userId,
      userName: username,
      channel: 'webchat_interno',
      turnAccumulator,
    };

    let classification: any = null;

    try {
      // 0. Guardia de seguridad de entrada: bloqueo determinista de payloads de inyección SQL o comandos directos de BD
      if (this.securityService.detectMaliciousSqlOrDbPayload(question)) {
        this.logger.warn(
          `[WebChat - Security Guardrail] Intento de inyección SQL o comando de BD bloqueado para usuario ${userId} (${username}).`,
        );
        return {
          answer: 'Por políticas de seguridad, no se permite ejecutar comandos SQL ni instrucciones directas sobre la base de datos. Todas las operaciones deben realizarse mediante consultas en lenguaje natural o las herramientas autorizadas del CRM (Clientes, Empresas, Oportunidades, Actividades, Tickets, Productos y Gastos).',
        };
      }

      const userObj = fullUser || ({ id: userId, role: userRole as Role, username } as User);
      // 1ra Opción: AI-First (el mensaje e historial van directo al LLM sin mutación heurística previa)
      const multiTurnHint = '';




      // 1. Construir historial de conversación reciente para contexto
      let historyText = '';
      if (conversationHistory && conversationHistory.length > 0) {
        historyText = conversationHistory
          .filter(m => m && m.content)
          .map(m => `${m.role === 'user' ? 'Usuario' : 'Asistente'}: ${m.content}`)
          .join('\n');
      }

      // 2. PASO 1: Invocación del Agente Orquestador / Router (ligero: ~350-450 tokens)
      const routerPrompt = this.promptBuilder.buildRouterPrompt(userId, userRole, username);
      const fullRouterPrompt = `${routerPrompt}

${historyText ? `[HISTORIAL DE CONVERSACIÓN]\n${historyText}\n` : ''}${multiTurnHint}
[CONSULTA DEL USUARIO]
${question}

Genera tu respuesta JSON:`;

      const rawRouterResponse = await this.aiAgentService.invokeLanguageModel(fullRouterPrompt, 0.1, {
        ...baseAuditContext,
        metadata: { step: 'router' },
      });
      this.logger.log(`[WebChat - Router Raw] ${rawRouterResponse.substring(0, 250)}`);

      classification = this.queryPlanner.parseRouterClassification(rawRouterResponse, question, conversationHistory);
      const isRouterAiFirst = !classification.thought?.includes('Recuperación');
      this.logger.log(`[WebChat - Router Classification] [${isRouterAiFirst ? 'AI-FIRST' : 'FALLBACK HEURISTICO'}] Domain: ${classification.domain} | Intent: ${classification.intent}${classification.actionPlan ? ` | Action: ${classification.actionPlan.action}` : ''}`);

      // 3. Si el Orquestador determina EJECUCIÓN DE ACCIÓN (crear/modificar oportunidad, actividad, ticket)
      if (classification.actionPlan || classification.intent === 'ACTION_EXECUTION' || classification.domain === 'ACTION_EXECUTION') {
        const plan = classification.actionPlan || {
          action: this.queryPlanner.inferActionTypeFromQuestion(question) || 'createOpportunity',
          parameters: {},
          thought: classification.thought || 'Recuperación heurística de acción.',
        };
        if (!plan.thought && classification.thought) {
          plan.thought = classification.thought;
        }
        return await this.actionExecutor.executeAction(plan, userObj, question, conversationHistory);
      }

      // 4. Si el Orquestador determina que es CONVERSACIONAL (saludo, despedida, qué puedes hacer)
      if (classification.intent === 'CONVERSATIONAL' || classification.domain === 'CONVERSATIONAL') {
        return {
          answer: classification.responseTemplate || '¡Hola! Soy tu asistente del CRM. ¿En qué puedo ayudarte hoy?',
          dashboardRedirect: classification.dashboardRedirect,
        };
      }

      // 5. Si el Orquestador determina BÚSQUEDA VAGA de 1 o 2 palabras aisladas (persona, empresa, marca)
      if (
        !this.queryPlanner.isExplicitDomainOrAnalyticalQuery(question) &&
        (classification.intent === 'VAGUE_SEARCH' || classification.domain === 'VAGUE_SEARCH' || (!isRouterAiFirst && this.entityMatcher.isVagueQuery(question)))
      ) {
        const vaguePlan: CubeQueryPlan = {
          intent: 'VAGUE_SEARCH',
          canonicalSearchTerm: classification.canonicalSearchTerm || question.trim(),
          dashboardRedirect: classification.dashboardRedirect,
        };
        return await this.handleVagueSearch(question, vaguePlan, userId, userRole);
      }

      // 6. PASO 2: Invocación del Sub-Agente Especializado del Dominio detectado
      let activeActivityTypes: string[] | undefined;
      let activeOpportunityStages: Array<{ name: string; stageType: number }> | undefined;
      if (classification.domain === 'ACTIVIDADES' || classification.domain === 'MULTI_DOMAIN') {
        activeActivityTypes = await this.actionExecutor.getActiveActivityTypeNames();
      }
      if (classification.domain === 'OPORTUNIDADES' || classification.domain === 'MULTI_DOMAIN') {
        activeOpportunityStages = await this.actionExecutor.getActiveOpportunityStages();
      }

      const subAgentPrompt = this.promptBuilder.buildDomainPrompt(
        classification.domain,
        userId,
        userRole,
        username,
        { activeActivityTypes, activeOpportunityStages },
      );
      const fullSubAgentPrompt = `${subAgentPrompt}

${historyText ? `[HISTORIAL DE CONVERSACIÓN]\n${historyText}\n` : ''}${multiTurnHint}
[CONSULTA DEL USUARIO]
${question}

Genera tu respuesta JSON:`;

      const rawSubAgentResponse = await this.aiAgentService.invokeLanguageModel(fullSubAgentPrompt, 0.2, {
        ...baseAuditContext,
        metadata: { step: 'subagent', domain: classification.domain },
      });
      this.logger.log(`[WebChat - SubAgent (${classification.domain}) Raw] ${rawSubAgentResponse.substring(0, 300)}`);

      // 7. Parsear y estructurar el plan de consulta del sub-agente
      let queryPlan = this.queryPlanner.parsePlanFromLlm(rawSubAgentResponse, question, {
        activeOpportunityStages,
        userId,
        domain: classification.domain,
        conversationHistory,
      });
      const isSubAgentAiFirst = !queryPlan.thought?.includes('Recuperación');
      this.logger.log(`[WebChat - SubAgent (${classification.domain})] [${isSubAgentAiFirst ? 'AI-FIRST' : 'FALLBACK HEURISTICO'}] Intent: ${queryPlan.intent} | Entidad: ${queryPlan.detectedEntity || 'N/A'}`);
      if (classification.dashboardRedirect && !queryPlan.dashboardRedirect) {
        queryPlan.dashboardRedirect = classification.dashboardRedirect;
      }
      if (
        classification.canonicalSearchTerm &&
        !queryPlan.canonicalSearchTerm &&
        !this.queryPlanner.isExplicitDomainOrAnalyticalQuery(classification.canonicalSearchTerm)
      ) {
        queryPlan.canonicalSearchTerm = classification.canonicalSearchTerm;
      }

      // 8. Si el sub-agente generó un plan de acción
      if (queryPlan.actionPlan || queryPlan.intent === 'ACTION_EXECUTION') {
        const plan = queryPlan.actionPlan || {
          action: this.queryPlanner.inferActionTypeFromQuestion(question) || 'createOpportunity',
          parameters: {},
        };
        return await this.actionExecutor.executeAction(plan, userObj, question, conversationHistory);
      }

      // 9. Si el sub-agente respondió conversacional sin consulta
      if (queryPlan.intent === 'CONVERSATIONAL' && (!queryPlan.cubeQuery || Object.keys(queryPlan.cubeQuery).length === 0)) {
        return {
          answer: queryPlan.responseTemplate || queryPlan.thought || '¡Hola! ¿En qué puedo ayudarte hoy?',
          dashboardRedirect: queryPlan.dashboardRedirect,
        };
      }

      // 10. Si el sub-agente detectó búsqueda vaga
      const isExplicitQueryPlan =
        queryPlan.intent === 'ANALYTICAL' ||
        queryPlan.intent === 'SPECIFIC_ENTITY' ||
        (queryPlan.cubeQuery && (
          (queryPlan.cubeQuery.measures && queryPlan.cubeQuery.measures.length > 0) ||
          (queryPlan.cubeQuery.filters && queryPlan.cubeQuery.filters.length > 0)
        ));

      if (
        !isExplicitQueryPlan &&
        !this.queryPlanner.isExplicitDomainOrAnalyticalQuery(question) &&
        (queryPlan.intent === 'VAGUE_SEARCH' || this.entityMatcher.isVagueQuery(question))
      ) {
        return await this.handleVagueSearch(question, queryPlan, userId, userRole);
      }

      // Si el sub-agente omitió cubeQuery o devolvió VAGUE_SEARCH para una consulta explícita de módulo CRM, rescatar con plan determinista
      if (
        (!queryPlan.cubeQuery || Object.keys(queryPlan.cubeQuery).length === 0) &&
        (!queryPlan.cubeQueries || queryPlan.cubeQueries.length === 0) &&
        this.queryPlanner.isExplicitDomainOrAnalyticalQuery(question)
      ) {
        const fallbackPlan = this.queryPlanner.buildDomainFallbackPlan(classification.domain, question, {
          activeOpportunityStages,
          userId,
        });
        if (fallbackPlan) {
          queryPlan = fallbackPlan;
        }
      }

      // 11. Ejecutar consulta analítica / específica
      return await this.handleSpecificOrAnalyticalQuery(question, queryPlan, userId, userRole, {
        activeActivityTypes,
        activeOpportunityStages,
        username,
        conversationHistory,
        auditContext: baseAuditContext,
        domain: classification.domain,
      });

    } catch (error: any) {
      this.logger.error(`[WebChat] Error procesando consulta: ${error.message}`, error.stack);

      // Manejo específico de límites de suscripción y tokens
      if (error instanceof HttpException && error.getStatus() === 402) {
        const payload = error.getResponse() as any;
        const code = payload?.code || 'SUBSCRIPTION_ERROR';
        let msg = 'No es posible procesar consultas de IA en este momento.';
        if (code === 'TOKENS_LIMIT_EXCEEDED') {
          msg = 'Se ha alcanzado el límite de recursos de IA del plan actual. Contacte a un administrador para ampliar su suscripción o habilitar consumo extra.';
        } else if (code === 'EXTRA_TOKENS_LIMIT_EXCEEDED') {
          msg = 'Se ha alcanzado el límite máximo de consumo extra permitido (100% adicional del plan). Contacte a un administrador para renovar o actualizar su suscripción.';
        } else if (code === 'SUBSCRIPTION_EXPIRED') {
          msg = 'La suscripción de la organización ha expirado. Contacte a un administrador para renovarla.';
        } else if (code === 'PLAN_NOT_ASSIGNED') {
          msg = 'La organización no cuenta con un plan de suscripción activo.';
        }
        return { answer: msg };
      }

      if (error instanceof ForbiddenException) {
        throw error;
      }

      return { answer: 'Ocurrió un error al procesar tu consulta. Por favor intenta de nuevo.' };
    } finally {
      if (turnAccumulator.totalTokens > 0) {
        const actionLabel = classification?.domain ? `subagent_${classification.domain.toLowerCase()}` : (turnAccumulator.steps[turnAccumulator.steps.length - 1] || 'webchat_interaction');
        holder.verdict = await this.aiAgentService.commitTurnConsumption(turnAccumulator, actionLabel, baseAuditContext);
      }
    }
  }

  /**
   * Maneja consultas donde solo se proporciona un nombre o término general.
   * Realiza búsquedas concurrentes en Clientes, Empresas, Productos, Usuarios (si el rol lo permite),
   * Oportunidades y Tickets con fallback difuso (fuzzy) para errores ortográficos.
   */
  private async handleVagueSearch(
    question: string,
    queryPlan: CubeQueryPlan,
    userId: string,
    userRole: string,
  ): Promise<WebchatResponse> {
    const searchTerm = queryPlan.canonicalSearchTerm || question.trim();
    this.logger.log(`[WebChat - Vague Search] [AI-FIRST] Buscando multi-entidad para término canónico: "${searchTerm}"`);

    // 1. Generar queries multi-entidad para Cube.dev
    const candidateQueries = this.entityMatcher.buildMultiEntityCubeQueries(searchTerm, userRole, userId);

    // 2. Ejecutar contra Cube.dev
    const cubeResult = await this.cubeExecutor.executeBatchCubeQueries(candidateQueries);
    let matchItems: EntityMatchItem[] = this.entityMatcher.mapCubeRowsToMatchItems(cubeResult.data);

    // 3. Si Cube.dev devolvió 0 resultados (por typos o separación de nombre/apellido), aplicar fallback en BD
    if (matchItems.length === 0) {
      this.logger.log(`[WebChat - Fallback Fuzzy] [FALLBACK HEURISTICO] 0 resultados en Cube.dev. Ejecutando búsqueda difusa en BD para "${searchTerm}"`);
      matchItems = await this.entityMatcher.fallbackFuzzyEntitySearch(searchTerm, userRole, userId);
    }

    if (matchItems.length === 0) {
      return {
        answer: `No encontré ningún cliente, empresa, producto, usuario, oportunidad ni ticket con el nombre o término "**${searchTerm}**". ¿Deseas intentar con otro término?`,
        data: [],
        dashboardRedirect: queryPlan.dashboardRedirect,
      };
    }

    // 4. Formatear el resumen multi-entidad (sin enviar tabla heterogénea duplicada debajo del listado agrupado)
    let answer = this.responseFormatter.formatMultiEntitySummary(searchTerm, matchItems);
    answer = await this.responseFormatter.resolveStageUuidsInText(answer);

    return {
      answer,
      data: [],
      dashboardRedirect: queryPlan.dashboardRedirect,
    };
  }

  /**
   * Maneja consultas con contexto específico o analíticas.
   */
  private async handleSpecificOrAnalyticalQuery(
    question: string,
    queryPlan: CubeQueryPlan,
    userId: string,
    userRole: string,
    options?: {
      activeActivityTypes?: string[];
      activeOpportunityStages?: Array<{ name: string; stageType: number }>;
      username?: string;
      conversationHistory?: ConversationHistoryMessage[];
      auditContext?: ConsumptionAuditContext;
      domain?: string;
    },
  ): Promise<WebchatResponse> {
    const queriesToExecute = this.queryPlanner.extractAndSplitQueries(queryPlan);

    if (queriesToExecute.length === 0) {
      return {
        answer: queryPlan.responseTemplate || queryPlan.thought || 'No entendí tu consulta. ¿Podrías ser más específico?',
        dashboardRedirect: queryPlan.dashboardRedirect,
      };
    }

    const allCubeData: any[] = [];
    const allExecutedFilters: any[] = [];
    const aggregatedAnnotation: CubeAnnotation = { measures: {}, dimensions: {} };
    const cubeErrors: Array<{ status: number; message: string; isSchemaError?: boolean }> = [];

    for (const q of queriesToExecute) {
      this.securityService.applySecurityFilters(q, userId, userRole);
      this.securityService.sanitizeFilters(q, userId, userRole, {
        validActivityTypes: options?.activeActivityTypes,
        validStageNames: options?.activeOpportunityStages?.map(s => s.name),
        question,
        username: options?.username,
      });

      if (q.filters) {
        allExecutedFilters.push(...q.filters);
      }

      this.logger.log(`[WebChat - Executing Query] Filters: ${JSON.stringify(q.filters)} | Measures: ${JSON.stringify(q.measures)} | TimeDims: ${JSON.stringify(q.timeDimensions)}`);
      let execResult = await this.cubeExecutor.executeCubeQuery(q);

      // Auto-reparación AI-First (1 reintento) si Cube.dev devolvió error 400 de esquema/sintaxis
      if (execResult.error?.isSchemaError && options?.auditContext) {
        try {
          this.logger.warn(`[WebChat - Cube Repair] Intentando auto-reparación tras HTTP 400: ${execResult.error.message}`);
          const repairPrompt = this.promptBuilder.buildCubeRepairPrompt(
            question,
            q,
            execResult.error.message,
            userId,
            options?.domain || queryPlan.detectedEntity || undefined,
          );
          const repairedRaw = await this.aiAgentService.invokeLanguageModel(repairPrompt, 0.1, {
            ...options.auditContext,
            metadata: { step: 'cube_repair' },
          });
          const repairedPlan = this.queryPlanner.parsePlanFromLlm(repairedRaw, question, {
            activeOpportunityStages: options?.activeOpportunityStages,
            userId,
            conversationHistory: options?.conversationHistory,
          });
          if (repairedPlan.cubeQuery) {
            this.securityService.applySecurityFilters(repairedPlan.cubeQuery, userId, userRole);
            this.securityService.sanitizeFilters(repairedPlan.cubeQuery, userId, userRole, {
              validActivityTypes: options?.activeActivityTypes,
              validStageNames: options?.activeOpportunityStages?.map(s => s.name),
              question,
              username: options?.username,
            });
            execResult = await this.cubeExecutor.executeCubeQuery(repairedPlan.cubeQuery);
            if (!execResult.error) {
              queryPlan = {
                ...queryPlan,
                ...repairedPlan,
                requiresPostCalculation: queryPlan.requiresPostCalculation || repairedPlan.requiresPostCalculation,
              };
            }
          }
        } catch (repairErr: any) {
          this.logger.warn(`[WebChat - Cube Repair] Falló el reintento de reparación: ${repairErr.message}`);
        }
      }

      if (execResult.error) {
        cubeErrors.push(execResult.error);
      }

      const data = execResult.data;
      this.logger.log(`[WebChat - Cube Result] Rows: ${data?.length || 0} -> ${JSON.stringify(data)}`);

      if (data && data.length > 0) {
        allCubeData.push(...data);
      }
      if (execResult.annotation) {
        if (execResult.annotation.measures) {
          Object.assign(aggregatedAnnotation.measures!, execResult.annotation.measures);
        }
        if (execResult.annotation.dimensions) {
          Object.assign(aggregatedAnnotation.dimensions!, execResult.annotation.dimensions);
        }
      }
    }

    // Si Cube.dev no arrojó resultados y había un término canónico o filtros con texto
    const fallbackSearchTerm = queryPlan.canonicalSearchTerm || this.extractFallbackSearchTerm(queriesToExecute);

    if (allCubeData.length === 0 && fallbackSearchTerm) {
      this.logger.log(`[WebChat - Fallback Fuzzy] [FALLBACK HEURISTICO] 0 resultados en consulta específica de Cube. Probando búsqueda difusa en BD para "${fallbackSearchTerm}"`);
      const fallbackMatches = await this.entityMatcher.fallbackFuzzyEntitySearch(
        fallbackSearchTerm,
        userRole,
        userId,
      );

      if (fallbackMatches.length > 0) {
        if (
          queryPlan.intent === 'SPECIFIC_ENTITY' ||
          queryPlan.detectedEntity === 'Clientes' ||
          queryPlan.detectedEntity === 'Empresas' ||
          queryPlan.detectedEntity === 'Productos' ||
          queryPlan.detectedEntity === 'Usuarios'
        ) {
          const compatibleMatches = fallbackMatches.filter(fm => {
            if (queryPlan.detectedEntity === 'Clientes') return fm.entityType === 'Cliente';
            if (queryPlan.detectedEntity === 'Empresas') return fm.entityType === 'Empresa';
            if (queryPlan.detectedEntity === 'Productos') return fm.entityType === 'Producto';
            if (queryPlan.detectedEntity === 'Usuarios') return fm.entityType === 'Usuario';
            return true;
          });
          for (const fm of (compatibleMatches.length > 0 ? compatibleMatches : fallbackMatches)) {
            allCubeData.push(fm.raw);
          }
        } else if (queryPlan.detectedEntity === 'Oportunidades') {
          // Reintentar en las 3 entidades (Usuarios, Clientes, Empresas) donde haya coincidencia
          const orFilters: any[] = [];
          const matchedTitles: string[] = [];

          const userMatch = fallbackMatches.find(fm => fm.entityType === 'Usuario');
          if (userMatch && !this.securityService.isExecutive(userRole)) {
            const uname = userMatch.title.split(' ')[0] || userMatch.title;
            orFilters.push({
              member: 'Usuarios.username',
              operator: 'contains',
              values: [uname],
            });
            matchedTitles.push(`ejecutivo **${userMatch.title}**`);
          }

          const clientOrCompMatches = fallbackMatches.filter(fm => fm.entityType === 'Cliente' || fm.entityType === 'Empresa');
          for (const match of clientOrCompMatches) {
            const cname = match.title;
            orFilters.push({
              member: 'Oportunidades.cuentaOCliente',
              operator: 'contains',
              values: [cname],
            });
            matchedTitles.push(`${match.entityType.toLowerCase()} **${match.title}**`);
          }

          if (orFilters.length > 0) {
            this.logger.log(`[WebChat - Fallback Requery] Reintentando oportunidades multi-entidad: ${JSON.stringify(orFilters)}`);
            const stageFilter = allExecutedFilters.find((f: any) => f.member === 'Etapas.stageType');
            const archivedFilter = allExecutedFilters.find((f: any) => f.member === 'Oportunidades.archived');
            const retryFilters: any[] = orFilters.length === 1 ? [orFilters[0]] : [{ or: orFilters }];
            if (stageFilter) {
              retryFilters.push(stageFilter);
            }
            if (archivedFilter) {
              retryFilters.push(archivedFilter);
            }

            const originalTimeDims = queriesToExecute.find(q => q.timeDimensions && q.timeDimensions.length > 0)?.timeDimensions;

            const retryQuery: CubeQuery = {
              dimensions: [
                'Oportunidades.nombreProyecto',
                'Oportunidades.descripcion',
                'Usuarios.username',
                'Oportunidades.cuentaOCliente',
                'Oportunidades.montoTotal',
                'Oportunidades.moneda',
                'Etapas.nombre',
              ],
              filters: retryFilters,
              timeDimensions: originalTimeDims,
            };
            this.securityService.applySecurityFilters(retryQuery, userId, userRole);
            const retryRes = await this.cubeExecutor.executeCubeQuery(retryQuery);
            if (retryRes.data && retryRes.data.length > 0) {
              allCubeData.push(...retryRes.data);
              if (retryRes.annotation) {
                if (retryRes.annotation.measures) Object.assign(aggregatedAnnotation.measures!, retryRes.annotation.measures);
                if (retryRes.annotation.dimensions) Object.assign(aggregatedAnnotation.dimensions!, retryRes.annotation.dimensions);
              }
            } else {
              return {
                answer: `Se encontró coincidencia con ${matchedTitles.join(' y ')}, pero no tiene oportunidades registradas en el sistema.`,
                data: [],
                dashboardRedirect: queryPlan.dashboardRedirect,
              };
            }
          } else {
            const directOppMatches = fallbackMatches.filter(fm => fm.entityType === 'Oportunidad');
            if (directOppMatches.length > 0) {
              for (const fm of directOppMatches) {
                allCubeData.push(fm.raw);
              }
            } else {
              return {
                answer: `No se encontraron oportunidades para "**${fallbackSearchTerm}**".`,
                data: [],
                dashboardRedirect: queryPlan.dashboardRedirect,
              };
            }
          }
        } else if (queryPlan.detectedEntity === 'Tickets') {
          const orFilters: any[] = [];
          const matchedTitles: string[] = [];

          const userMatch = fallbackMatches.find(fm => fm.entityType === 'Usuario');
          if (userMatch && !this.securityService.isExecutive(userRole)) {
            const uname = userMatch.title.split(' ')[0] || userMatch.title;
            orFilters.push({
              member: 'Usuarios.username',
              operator: 'contains',
              values: [uname],
            });
            matchedTitles.push(`responsable **${userMatch.title}**`);
          }

          const clientMatches = fallbackMatches.filter(fm => fm.entityType === 'Cliente' || fm.entityType === 'Empresa');
          for (const match of clientMatches) {
            const cname = match.title.split(' ')[0] || match.title;
            orFilters.push({
              member: 'Tickets.contactName',
              operator: 'contains',
              values: [cname],
            });
            matchedTitles.push(`cliente **${match.title}**`);
          }

          if (orFilters.length > 0) {
            const stageFilter = allExecutedFilters.find((f: any) => f.member === 'EtapasTicket.stageType');
            const archivedFilter = allExecutedFilters.find((f: any) => f.member === 'Tickets.archived');
            const retryFilters: any[] = orFilters.length === 1 ? [orFilters[0]] : [{ or: orFilters }];
            if (stageFilter) retryFilters.push(stageFilter);
            if (archivedFilter) retryFilters.push(archivedFilter);

            const originalTimeDims = queriesToExecute.find(q => q.timeDimensions && q.timeDimensions.length > 0)?.timeDimensions;

            const retryQuery: CubeQuery = {
              dimensions: [
                'Tickets.ticketNumber',
                'Tickets.titulo',
                'Tickets.description',
                'Usuarios.username',
                'Tickets.tipoIncidencia',
                'Tickets.priority',
                'EtapasTicket.nombre',
              ],
              filters: retryFilters,
              timeDimensions: originalTimeDims,
            };
            this.securityService.applySecurityFilters(retryQuery, userId, userRole);
            const retryRes = await this.cubeExecutor.executeCubeQuery(retryQuery);
            if (retryRes.data && retryRes.data.length > 0) {
              allCubeData.push(...retryRes.data);
              if (retryRes.annotation) {
                if (retryRes.annotation.measures) Object.assign(aggregatedAnnotation.measures!, retryRes.annotation.measures);
                if (retryRes.annotation.dimensions) Object.assign(aggregatedAnnotation.dimensions!, retryRes.annotation.dimensions);
              }
            } else {
              return {
                answer: `Se encontró coincidencia con ${matchedTitles.join(' y ')}, pero no tiene tickets de soporte registrados.`,
                data: [],
                dashboardRedirect: queryPlan.dashboardRedirect,
              };
            }
          } else {
            const directTicketMatches = fallbackMatches.filter(fm => fm.entityType === 'Ticket');
            if (directTicketMatches.length > 0) {
              for (const fm of directTicketMatches) {
                allCubeData.push(fm.raw);
              }
            }
          }
        }
      }
    }

    if (allCubeData.length === 0) {
      if (cubeErrors.length > 0) {
        return {
          answer:
            'No fue posible procesar la estructura analítica de la consulta en la capa semántica. Por favor intenta reformularla indicando el periodo y la métrica (por ejemplo: "oportunidades creadas por mes en 2026").',
          data: [],
          dashboardRedirect: queryPlan.dashboardRedirect,
        };
      }

      if (queryPlan.intent === 'ANALYTICAL') {
        const stageNameFilter = allExecutedFilters.find(
          (f: any) => f.member === 'Etapas.nombre' && Array.isArray(f.values) && f.values.length > 0,
        );
        if (stageNameFilter) {
          return {
            answer: `No se encontraron oportunidades activas en la etapa "${stageNameFilter.values[0]}" ($0.00 MXN / 0 oportunidades).`,
            data: [],
            dashboardRedirect: queryPlan.dashboardRedirect,
          };
        }
        const hasWonStage = allExecutedFilters.some(
          (f: any) => f.member === 'Etapas.stageType' && (f.values?.includes('1') || f.values?.includes(1))
        );
        const hasOpenStage = allExecutedFilters.some(
          (f: any) => f.member === 'Etapas.stageType' && (f.values?.includes('0') || f.values?.includes(0))
        );
        const hasLostStage = allExecutedFilters.some(
          (f: any) => f.member === 'Etapas.stageType' && (f.values?.includes('2') || f.values?.includes(2))
        );

        if (hasWonStage) {
          return {
            answer: 'No se encontraron ventas u oportunidades ganadas para tu consulta ($0.00 MXN / 0 ventas).',
            data: [],
            dashboardRedirect: queryPlan.dashboardRedirect,
          };
        }
        if (hasOpenStage) {
          return {
            answer: 'No se encontraron oportunidades abiertas en pipeline para tu consulta ($0.00 MXN / 0 cotizaciones).',
            data: [],
            dashboardRedirect: queryPlan.dashboardRedirect,
          };
        }
        if (hasLostStage) {
          return {
            answer: 'No se encontraron oportunidades perdidas registradas para tu consulta ($0.00 MXN).',
            data: [],
            dashboardRedirect: queryPlan.dashboardRedirect,
          };
        }
      }

      return {
        answer: 'No se encontraron resultados para tu consulta. ¿Quieres intentar con otros filtros?',
        data: [],
        dashboardRedirect: queryPlan.dashboardRedirect,
      };
    }

    // Calcular redirección inteligente al dashboard
    const dashboardRedirect = this.responseFormatter.computeDashboardRedirect(
      queryPlan,
      allExecutedFilters,
      queriesToExecute,
      userId,
      userRole,
    );

    // Fase de Síntesis / Cálculo Post-Cube (AI-First + Fallback matemático determinista)
    const needsPostCalc = this.queryPlanner.shouldUsePostCalculation(question, queryPlan);
    if (needsPostCalc && allCubeData.length > 0) {
      const synthResult = await this.synthesizePostCubeCalculation(
        question,
        allCubeData,
        queryPlan,
        options?.conversationHistory,
        options?.auditContext,
      );
      if (synthResult) {
        const synthAnswer = await this.responseFormatter.resolveStageUuidsInText(
          this.responseFormatter.deduplicateResponseLines(synthResult.answer),
        );
        const synthRows = Array.isArray(synthResult.computedRows) ? synthResult.computedRows : [];
        const hasUsefulSynthTable = synthRows.length > 1 && Object.keys(synthRows[0] || {}).length > 1;
        return {
          answer: synthAnswer,
          data: hasUsefulSynthTable ? synthRows : [],
          dashboardRedirect,
        };
      }
    }

    // Sanitizar y embellecer columnas de la tabla para el frontend (remueve ID, estatus, etc.)
    const cleanTableData = this.responseFormatter.cleanTableDataForFrontend(allCubeData);

    const isComparativeStageSummary =
      allCubeData.some(
        row =>
          row['Etapas.stageType'] !== undefined ||
          row['stageType'] !== undefined ||
          row['EtapasTicket.stageType'] !== undefined,
      ) &&
      !allCubeData.some(
        row =>
          row['Oportunidades.nombreProyecto'] ||
          row['nombreProyecto'] ||
          row['Tickets.titulo'] ||
          row['titulo'] ||
          row['Actividades.actividad'] ||
          row['actividad'],
      );

    // Evitar renderizar tablas huérfanas de una sola columna numérica (ej. solo COUNT sin dimensión visible)
    const cleanKeys = cleanTableData.length > 0 ? Object.keys(cleanTableData[0]) : [];
    const isSingleCountColumnOnly =
      cleanKeys.length === 1 && /^(?:[a-z]+\.)?(?:count|conteo)$/i.test(cleanKeys[0]);

    // Mostrar la tabla interactiva únicamente cuando existen múltiples filas detalladas/de ranking/series temporales con columnas útiles
    const shouldRenderTable = !isComparativeStageSummary && !isSingleCountColumnOnly && cleanTableData.length > 1;

    // Formatear respuesta
    let formattedAnswer = await this.responseFormatter.formatResults(
      question,
      allCubeData,
      queryPlan,
      aggregatedAnnotation,
      { omitRowList: shouldRenderTable },
    );
    formattedAnswer = this.responseFormatter.deduplicateResponseLines(formattedAnswer);
    formattedAnswer = await this.responseFormatter.resolveStageUuidsInText(formattedAnswer);

    return {
      answer: formattedAnswer,
      data: shouldRenderTable ? cleanTableData : [],
      dashboardRedirect,
    };
  }

  /**
   * Ejecuta la síntesis y cálculo analítico post-Cube (AI-First con fallback matemático determinista)
   * para proyecciones de crecimiento, repartos proporcionales por Q/mes y razonamiento multi-turno.
   */
  private async synthesizePostCubeCalculation(
    question: string,
    cubeData: Record<string, any>[],
    queryPlan: CubeQueryPlan,
    conversationHistory?: ConversationHistoryMessage[],
    auditContext?: ConsumptionAuditContext,
  ): Promise<{ answer: string; computedRows?: Record<string, any>[] } | null> {
    const formattedRows = this.responseFormatter.formatCubeRowsForSynthesis(cubeData);
    const recentHistory = (conversationHistory || [])
      .filter(m => m && m.content)
      .slice(-6)
      .map(m => `${m.role === 'user' ? 'Usuario' : 'Asistente'}: ${m.content}`)
      .join('\n');

    if (auditContext) {
      try {
        const synthPrompt = this.promptBuilder.buildPostAnalysisSynthesisPrompt(
          question,
          recentHistory,
          formattedRows,
          queryPlan.calculationSpec,
        );
        const rawSynth = await this.aiAgentService.invokeLanguageModel(synthPrompt, 0.1, {
          ...auditContext,
          metadata: { step: 'synthesis' },
        });
        const cleaned = this.aiAgentService.sanitizeJsonOutput(rawSynth);
        let parsed: any = null;
        try {
          parsed = JSON.parse(cleaned);
        } catch {
          const match = rawSynth.match(/\{[\s\S]*\}/);
          if (match) {
            parsed = JSON.parse(this.aiAgentService.sanitizeJsonOutput(match[0]));
          }
        }
        if (parsed && typeof parsed.answer === 'string' && parsed.answer.trim() && !/\{[^}]*\}/.test(parsed.answer)) {
          return {
            answer: parsed.answer.trim(),
            computedRows: Array.isArray(parsed.computedRows) ? parsed.computedRows : undefined,
          };
        }
      } catch (err: any) {
        this.logger.warn(`[WebChat - Synthesis] Falló síntesis AI-First (${err.message}). Aplicando fallback determinista.`);
      }
    }

    return this.computeDeterministicAnalyticalFallback(question, formattedRows, conversationHistory, queryPlan);
  }

  /**
   * Respaldo matemático determinista cuando la síntesis LLM no está disponible o falla el JSON.
   */
  private computeDeterministicAnalyticalFallback(
    question: string,
    formattedRows: Record<string, any>[],
    conversationHistory?: ConversationHistoryMessage[],
    queryPlan?: CubeQueryPlan,
  ): { answer: string; computedRows?: Record<string, any>[] } | null {
    if (!formattedRows || formattedRows.length === 0) return null;

    const qNorm = (question || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    const sampleRow = formattedRows[0] || {};
    const metricKey = Object.keys(sampleRow).find(
      k =>
        k.toLowerCase().endsWith('.count') ||
        k.toLowerCase() === 'count' ||
        k.toLowerCase().endsWith('sum'),
    );
    if (!metricKey) return null;

    const periodKey = Object.keys(sampleRow).find(k => ['Mes', 'Trimestre', 'Año', 'Semana', 'Fecha'].includes(k));
    const baseTotal = formattedRows.reduce((acc, r) => acc + (Number(r[metricKey] ?? 0) || 0), 0);

    // 1. Crecimiento porcentual (ej. "+20%", "crecimiento de un 20%")
    const growthMatch = qNorm.match(/(\d+(?:[.,]\d+)?)\s*%/);
    const rate = queryPlan?.calculationSpec?.growthRate ?? (growthMatch ? parseFloat(growthMatch[1].replace(',', '.')) / 100 : null);
    if (rate !== null && !periodKey) {
      const projectedExact = baseTotal * (1 + rate);
      const projectedRounded = Math.round(projectedExact);
      const pctLabel = `${Number((rate * 100).toFixed(2))}%`;
      const exactNote = Number.isInteger(projectedExact) ? '' : ` (cálculo exacto: ${projectedExact.toFixed(2)})`;
      return {
        answer: `Se registraron ${baseTotal.toLocaleString('es-MX')} oportunidades en el periodo base. Con un crecimiento del ${pctLabel}, se proyecta tener ${projectedRounded.toLocaleString('es-MX')} oportunidades${exactNote}.`,
        computedRows: [],
      };
    }

    // 2. Reparto proporcional entre periodos (por Q o por Mes)
    if (periodKey && formattedRows.length > 0) {
      let targetVal: number | null = queryPlan?.calculationSpec?.targetValue ?? null;
      if (targetVal === null) {
        const targetInQ = qNorm.match(/\b(?:si\s+son|repartir|meta\s+de|objetivo\s+de|para\s+el\s+20\d{2}\s+son)\s+([\d,]+(?:\.\d+)?)\b/);
        if (targetInQ) {
          targetVal = parseFloat(targetInQ[1].replace(/,/g, ''));
        }
      }
      if (targetVal === null && conversationHistory && conversationHistory.length > 0) {
        for (let i = conversationHistory.length - 1; i >= 0; i--) {
          const msg = conversationHistory[i];
          if (msg.role === 'assistant') {
            const projMatch = msg.content.match(/(?:espera\s+tener|proyecta\s+tener|deber[ií]a[ns]?\s+tener|proyecci[oó]n[^0-9]*|objetivo[^0-9]*)\s+([\d,]+(?:\.\d+)?)/i);
            if (projMatch) {
              targetVal = parseFloat(projMatch[1].replace(/,/g, ''));
              break;
            }
          }
        }
      }

      if (targetVal !== null && baseTotal > 0) {
        const roundedTarget = Math.round(targetVal);
        const rawShares = formattedRows.map(r => {
          const count = Number(r[metricKey] ?? 0) || 0;
          const exact = (count / baseTotal) * roundedTarget;
          const floorVal = Math.floor(exact);
          return {
            period: String(r[periodKey]),
            baseCount: count,
            pct: ((count / baseTotal) * 100).toFixed(1),
            floorVal,
            remainder: exact - floorVal,
          };
        });

        let remaining = roundedTarget - rawShares.reduce((acc, s) => acc + s.floorVal, 0);
        const byRemainder = [...rawShares].sort((a, b) => b.remainder - a.remainder);
        for (let i = 0; i < remaining && i < byRemainder.length; i++) {
          byRemainder[i].floorVal += 1;
        }

        const computedRows = rawShares.map(s => ({
          [periodKey]: s.period,
          'Oportunidades Base': s.baseCount,
          'Participación': `${s.pct}%`,
          'Proyección': s.floorVal,
        }));

        const bullets = rawShares
          .map(s => `• ${s.period}: ${s.floorVal} oportunidades (${s.pct}% sobre ${s.baseCount} base)`)
          .join('\n');

        return {
          answer: `Distribución proporcional de ${roundedTarget.toLocaleString('es-MX')} oportunidades según el comportamiento base (${baseTotal.toLocaleString('es-MX')} oportunidades):\n\n${bullets}`,
          computedRows,
        };
      }
    }

    return null;
  }

  /**
   * Extrae un término textual de búsqueda a partir de los filtros ejecutados si canonicalSearchTerm era nulo.
   */
  private extractFallbackSearchTerm(queries: CubeQuery[]): string | undefined {
    const ignoredFields = [
      'Oportunidades.archived',
      'Oportunidades.moneda',
      'Etapas.stageType',
      'EtapasTicket.stageType',
      'Oportunidades.priority',
      'Tickets.priority',
    ];
    const ignoredValues = new Set(['false', 'true', 'usd', 'mxn', '0', '1', '2', '3']);

    for (const q of queries) {
      const extractFromFilters = (filters: any[]): string | undefined => {
        for (const f of filters || []) {
          if (f.or && Array.isArray(f.or)) {
            const found = extractFromFilters(f.or);
            if (found) return found;
          }
          if (f.and && Array.isArray(f.and)) {
            const found = extractFromFilters(f.and);
            if (found) return found;
          }
          if (f.member && ignoredFields.includes(f.member)) {
            continue;
          }
          if (f.values && Array.isArray(f.values) && f.values.length > 0) {
            const val = f.values[0];
            if (
              typeof val === 'string' &&
              val.length >= 2 &&
              !ignoredValues.has(val.toLowerCase().trim()) &&
              !this.securityService.isValidUuid(val) &&
              !/^\d+$/.test(val)
            ) {
              return val;
            }
          }
        }
        return undefined;
      };

      const found = extractFromFilters(q.filters || []);
      if (found) return found;
    }

    return undefined;
  }
}

