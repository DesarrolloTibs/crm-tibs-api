export interface CubeQueryFilter {
  member: string;
  operator: 'equals' | 'notEquals' | 'contains' | 'notContains' | 'gt' | 'gte' | 'lt' | 'lte' | 'set' | 'notSet' | 'inDateRange' | 'beforeDate' | 'afterDate';
  values?: any[];
}

export interface CubeTimeDimension {
  dimension: string;
  dateRange?: string | [string, string];
  granularity?: 'day' | 'week' | 'month' | 'quarter' | 'year' | 'hour';
}

export interface CubeQuery {
  measures?: string[];
  dimensions?: string[];
  filters?: CubeQueryFilter[];
  order?: Record<string, 'asc' | 'desc'> | Array<[string, 'asc' | 'desc']>;
  limit?: number;
  timeDimensions?: CubeTimeDimension[];
}

export interface DashboardRedirect {
  tab?: string;
  executiveId?: string;
  dateStart?: string;
  dateEnd?: string;
  pipelineId?: string;
  helpdeskId?: string;
}

export type WebchatDomain =
  | 'OPORTUNIDADES'
  | 'TICKETS'
  | 'CLIENTES_EMPRESAS'
  | 'ACTIVIDADES'
  | 'GASTOS'
  | 'PRODUCTOS'
  | 'VAGUE_SEARCH'
  | 'CONVERSATIONAL'
  | 'ACTION_EXECUTION'
  | 'MULTI_DOMAIN';

export type WebchatActionType =
  | 'createOpportunity'
  | 'modifyOpportunity'
  | 'createActivity'
  | 'modifyActivity'
  | 'createTicket'
  | 'modifyTicket'
  | 'createClient'
  | 'modifyClient'
  | 'createCompany'
  | 'modifyCompany'
  | 'createExpense'
  | 'modifyExpense'
  | 'createProduct'
  | 'modifyProduct';

export interface WebchatActionPlan {
  action: WebchatActionType;
  parameters: Record<string, any>;
  thought?: string;
}

export interface RouterClassification {
  thought?: string;
  intent: 'VAGUE_SEARCH' | 'SPECIFIC_ENTITY' | 'ANALYTICAL' | 'CONVERSATIONAL' | 'ACTION_EXECUTION';
  domain: WebchatDomain;
  canonicalSearchTerm?: string;
  responseTemplate?: string;
  actionPlan?: WebchatActionPlan | null;
  dashboardRedirect?: DashboardRedirect | null;
}

export interface CubeCalculationSpec {
  type?: 'growth' | 'distribution' | 'ranking' | 'comparison' | 'custom';
  targetValue?: number;
  growthRate?: number;
  note?: string;
}

export interface CubeQueryPlan {
  thought?: string;
  intent?: 'VAGUE_SEARCH' | 'SPECIFIC_ENTITY' | 'ANALYTICAL' | 'CONVERSATIONAL' | 'ACTION_EXECUTION';
  detectedEntity?: 'Clientes' | 'Usuarios' | 'Productos' | 'Oportunidades' | 'Tickets' | 'Actividades' | 'Gastos' | 'Empresas' | null;
  canonicalSearchTerm?: string;
  cubeQuery?: CubeQuery;
  cubeQueries?: CubeQuery[];
  actionPlan?: WebchatActionPlan | null;
  responseTemplate?: string;
  dashboardRedirect?: DashboardRedirect | null;
  requiresPostCalculation?: boolean;
  calculationSpec?: CubeCalculationSpec | null;
}

export interface CubeAnnotationMember {
  title?: string;
  shortTitle?: string;
  type?: string;
  format?: string;
  description?: string;
}

export interface CubeAnnotation {
  measures?: Record<string, CubeAnnotationMember>;
  dimensions?: Record<string, CubeAnnotationMember>;
  segments?: Record<string, CubeAnnotationMember>;
  timeDimensions?: Record<string, CubeAnnotationMember>;
}

export interface CubeExecutionError {
  status: number;
  message: string;
  isSchemaError?: boolean;
}

export interface CubeExecutionResult {
  data: Record<string, any>[];
  annotation?: CubeAnnotation;
  error?: CubeExecutionError;
}

export interface WebchatResponse {
  answer: string;
  data?: Record<string, any>[];
  dashboardRedirect?: DashboardRedirect | null;
}

export interface ConversationHistoryMessage {
  role: string;
  content: string;
}

export interface EntityMatchItem {
  entityType: 'Cliente' | 'Usuario' | 'Producto' | 'Oportunidad' | 'Ticket' | 'Empresa';
  id: string;
  title: string;
  subtitle?: string;
  details?: Record<string, any>;
  raw: Record<string, any>;
}

export interface MultiEntitySearchResult {
  searchTerm: string;
  items: EntityMatchItem[];
  groupedByEntity: Record<string, EntityMatchItem[]>;
  totalCount: number;
}

