import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException, Inject, Optional } from '@nestjs/common';
import type { Response } from 'express';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Brackets, In, Not } from 'typeorm';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Conversation } from './entities/conversation.entity';
import { Message } from './entities/message.entity';
import { Client } from '../clients/entities/client.entity';
import { User } from '../users/entities/user.entity';
import { Role } from '../role.enum';
import { ChannelConfig } from './entities/channel-config.entity';
import { WhatsAppTemplate } from './entities/whatsapp-template.entity';
import { ConversationsGateway } from './conversations.gateway';
import { AiAgentService } from './ai-agent.service';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { ClientsService } from '../clients/clients.service';
import { PhoneUtils } from '../common/utils/phone.utils';
import { NOTIFICATION_EVENTS } from '../common/events/notification.events';
import { CONVERSATION_EVENTS } from '../common/events/conversation.events';
import { SendTemplateMessageDto, UpsertBaseTemplateDto, SelectExistingBaseTemplateDto } from './dto/conversations.dto';
import { SpeechToTextService } from './speech-to-text.service';
import { StorageService } from '../storage/storage.service';
import { AudioAuditService } from '../subscriptions/audio-audit.service';

/**
 * Margen de seguridad para la ventana de atención de WhatsApp antes del corte estricto de Meta (24h).
 * Se define en 23 horas para prevenir rechazos y fallos de entrega en tránsito.
 */
export const WHATSAPP_WINDOW_HOURS_MARGIN = 23;

/**
 * Nombre técnico oficial e inmutable de la plantilla base en Meta.
 * Meta exige que el nombre sea exactamente este y no permite alterarlo una vez registrada.
 */
export const WHATSAPP_BASE_TEMPLATE_NAME = 'crm_inicio_conversacion';

/**
 * Mensaje base predeterminado de inicio de conversación que cumple con el ratio de longitud de Meta.
 */
export const WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY =
  'Hola {{1}}, ¿cómo estás? Me comunico contigo para dar seguimiento y revisar lo siguiente:';

@Injectable()
export class ConversationsService {
  private static readonly AUDIO_DISABLED_REPLY_TEXT =
    'Por el momento no puedo escuchar audios. Por favor, envíame un mensaje escrito para poder ayudarte.';
  private readonly logger = new Logger('ConversationsService');
  private aiDebounceTimers: Map<string, NodeJS.Timeout> = new Map();

  constructor(
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Client)
    private readonly clientRepository: Repository<Client>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(ChannelConfig)
    private readonly channelConfigRepository: Repository<ChannelConfig>,
    @InjectRepository(WhatsAppTemplate)
    private readonly whatsAppTemplateRepository: Repository<WhatsAppTemplate>,
    private readonly gateway: ConversationsGateway,
    private readonly aiAgentService: AiAgentService,
    private readonly eventEmitter: EventEmitter2,
    private readonly clientsService: ClientsService,
    @Inject(CACHE_MANAGER)
    private readonly cacheManager: Cache,
    private readonly speechToTextService: SpeechToTextService,
    private readonly storageService: StorageService,
    @Optional()
    private readonly audioAuditService?: AudioAuditService,
  ) {}

  private sanitizeUserForResponse<T extends Partial<User> | null | undefined>(user: T): T {
    if (!user || typeof user !== 'object') return user;
    const { password, resetPasswordToken, resetPasswordExpires, ...safeUser } = user as any;
    return safeUser as T;
  }

  private sanitizeMessageForResponse(message: Message): Message {
    if (message?.senderUser) {
      message.senderUser = this.sanitizeUserForResponse(message.senderUser);
    }
    return message;
  }

  /**
   * Lista las conversaciones activas.
   * Filtra por ejecutivo asignado si no es administrador.
   */
  async findAll(userId?: string, isAdmin: boolean = false): Promise<any[]> {
    const query = this.conversationRepository.createQueryBuilder('c')
      .leftJoinAndSelect('c.client', 'client')
      .leftJoin('c.assignedUser', 'assignedUser')
      .addSelect([
        'assignedUser.id',
        'assignedUser.username',
        'assignedUser.email',
        'assignedUser.role',
        'assignedUser.isActive',
        'assignedUser.profileImageUrl',
      ]);

    if (!isAdmin && userId) {
      query.where('c.assignedUserId = :userId', { userId });
    }

    const conversations = await query.orderBy('c.updatedAt', 'DESC').getMany();

    if (conversations.length === 0) {
      return [];
    }

    // Cargar usuarios asignados desde public.users si no están en el esquema local del tenant
    const missingUserIds = conversations
      .filter((c) => c.assignedUserId && !c.assignedUser)
      .map((c) => c.assignedUserId);

    if (missingUserIds.length > 0) {
      try {
        const publicUsers: any[] = await this.conversationRepository.manager.query(
          `SELECT id, username, email, role, "isActive" FROM public.users WHERE id::text IN (${missingUserIds.map((_, i) => `$${i + 1}`).join(',')})`,
          missingUserIds
        );
        const publicUserMap = new Map(publicUsers.map((u) => [u.id, u]));

        for (const conv of conversations) {
          if (conv.assignedUserId && !conv.assignedUser && publicUserMap.has(conv.assignedUserId)) {
            conv.assignedUser = publicUserMap.get(conv.assignedUserId);
          }
        }
      } catch (err) {
        this.logger.warn(`No se pudieron cargar usuarios de public.users: ${err.message}`);
      }
    }



    const conversationIds = conversations.map((c) => c.id);

    // Obtener el último mensaje de todas las conversaciones en una sola consulta para evitar N+1 queries y deadlocks
    const lastMessages = await this.messageRepository.createQueryBuilder('m')
      .leftJoin('m.senderUser', 'senderUser')
      .addSelect([
        'senderUser.id',
        'senderUser.username',
        'senderUser.email',
        'senderUser.role',
        'senderUser.isActive',
        'senderUser.profileImageUrl',
      ])
      .where('m.conversationId IN (:...conversationIds)', { conversationIds })
      .orderBy('m.createdAt', 'DESC')
      .getMany();

    const lastMessageMap = new Map<string, Message>();
    for (const msg of lastMessages) {
      if (!lastMessageMap.has(msg.conversationId)) {
        lastMessageMap.set(msg.conversationId, this.sanitizeMessageForResponse(msg));
      }
    }

    return conversations.map((conv) => {
      if (conv.assignedUser) {
        conv.assignedUser = this.sanitizeUserForResponse(conv.assignedUser);
      }
      const is24HourWindowActive = conv.channel !== 'whatsapp' || (
        !!conv.lastCustomerMessageAt &&
        (Date.now() - new Date(conv.lastCustomerMessageAt).getTime()) < WHATSAPP_WINDOW_HOURS_MARGIN * 60 * 60 * 1000
      );
      const windowExpiresAt = conv.lastCustomerMessageAt
        ? new Date(new Date(conv.lastCustomerMessageAt).getTime() + 24 * 60 * 60 * 1000)
        : null;
      const safetyWindowExpiresAt = conv.lastCustomerMessageAt
        ? new Date(new Date(conv.lastCustomerMessageAt).getTime() + WHATSAPP_WINDOW_HOURS_MARGIN * 60 * 60 * 1000)
        : null;

      return {
        ...conv,
        is24HourWindowActive,
        windowExpiresAt,
        safetyWindowExpiresAt,
        lastMessage: lastMessageMap.get(conv.id) || null,
      };
    });
  }



  private formatMessageContent(content: string): string {
    if (!content) return content;
    const baseUrl = (process.env.API_URL || process.env.PUBLIC_SERVER_URL || 'http://localhost:3000').replace(/\/$/, '');

    let formatted = content;

    // 1. Formatear cualquier ruta relativa de uploads a URL absoluta
    formatted = formatted.replace(/(:\s*|\(\s*|\s+)(\/)?uploads\//gi, (match, prefix) => {
      return `${prefix || ''}${baseUrl}/uploads/`;
    });

    return formatted;
  }

  /**
   * Obtiene los mensajes de una conversación específica.
   */
  async findMessages(conversationId: string): Promise<Message[]> {
    const messages = await this.messageRepository.find({
      where: { conversationId },
      order: { createdAt: 'ASC' },
      relations: ['senderUser'],
    });
    return messages.map((m) => {
      if (m.content) {
        m.content = this.formatMessageContent(m.content);
      }
      return this.sanitizeMessageForResponse(m);
    });
  }

  /**
   * Enlaza automáticamente conversaciones huérfanas de un cliente por su número telefónico o correo.
   */
  async autoLinkClientConversations(clientId: string, phone?: string | null): Promise<void> {
    if (!clientId || !phone) return;
    try {
      const variants = PhoneUtils.getPhoneVariants(phone);
      const suffix = PhoneUtils.extractSubscriberSuffix(phone);
      if (variants.length === 0) return;

      const qb = this.conversationRepository.createQueryBuilder()
        .update(Conversation)
        .set({ clientId })
        .where('clientId IS NULL');

      qb.andWhere(new Brackets((inner) => {
        inner.where('externalId IN (:...variants)', { variants });
        if (suffix && suffix.length >= 8) {
          inner.orWhere("REGEXP_REPLACE(externalId, '[^0-9]', '', 'g') LIKE :suffix", { suffix: `%${suffix}` });
        }
      }));

      await qb.execute();
    } catch (err: any) {
      this.logger.warn(`No se pudieron auto-vincular conversaciones para cliente ${clientId}: ${err.message}`);
    }
  }

  /**
   * Obtiene una conversación por canal e ID externo (por ejemplo, visitorId de webchat).
   */
  async findByChannelAndExternalId(channel: string, externalId: string): Promise<Conversation | null> {
    return this.conversationRepository.findOne({ where: { channel, externalId }, relations: ['client'] });
  }

  /**
   * Registra y procesa un mensaje entrante (simulado, webhook real de Meta o webchat externo).
   */
  async receiveIncomingMessage(
    channel: string,
    externalId: string,
    clientNickname: string,
    text: string,
    channelConfigId?: string,
    externalMessageId?: string,
    contactInfo?: { email?: string; phone?: string },
    messageType: string = 'text',
    mediaUrl?: string | null,
    mediaMimeType?: string | null,
    mediaDuration?: number | null,
    options?: { skipAiReply?: boolean },
  ): Promise<Message> {
    // 1. Buscar o crear la conversación
    let conversation = await this.conversationRepository.findOne({
      where: { channel, externalId },
    });

    if (!conversation) {
      const config = await this.aiAgentService.getOrInitConfig();
      
      // Intentar resolver cliente existente por teléfono en WhatsApp usando búsqueda inteligente de variantes
      let linkedClientId: string | null = null;
      if (channel === 'whatsapp') {
        const existingClient = await this.clientsService.findByPhone(externalId);
        if (existingClient) {
          linkedClientId = existingClient.id;
          clientNickname = `${existingClient.nombre} ${existingClient.apellido || ''}`.trim();
        } else {
          // Crear nuevo contacto para WhatsApp
          const newClient = this.clientRepository.create({
            nombre: clientNickname,
            apellido: '',
            correo: null,
            telefono: externalId,
            ejecutivo_id: config.defaultUserId || undefined,
          });
          const savedClient: Client = await this.clientRepository.save(newClient) as unknown as Client;
          linkedClientId = savedClient.id;
        }
      } else if (channel === 'webchat') {
        // Para Webchat: intentar resolver cliente existente por correo o teléfono si fue suministrado
        if (contactInfo?.email) {
          const existingByEmail = await this.clientRepository.findOne({
            where: { correo: contactInfo.email },
          });
          if (existingByEmail) {
            linkedClientId = existingByEmail.id;
            clientNickname = `${existingByEmail.nombre} ${existingByEmail.apellido || ''}`.trim() || clientNickname;
          }
        }
        if (!linkedClientId && contactInfo?.phone) {
          const existingByPhone = await this.clientsService.findByPhone(contactInfo.phone);
          if (existingByPhone) {
            linkedClientId = existingByPhone.id;
            clientNickname = `${existingByPhone.nombre} ${existingByPhone.apellido || ''}`.trim() || clientNickname;
          }
        }

        if (!linkedClientId) {
          const newClient = this.clientRepository.create({
            nombre: clientNickname,
            apellido: '',
            correo: contactInfo?.email || null,
            telefono: contactInfo?.phone || null,
            ejecutivo_id: config.defaultUserId || undefined,
          });
          const savedClient: Client = await this.clientRepository.save(newClient) as unknown as Client;
          linkedClientId = savedClient.id;
        }
      } else {
        // Para Messenger/Instagram crear nuevo contacto inicial
        const newClient = this.clientRepository.create({
          nombre: clientNickname,
          apellido: '',
          correo: null,
          telefono: null,
          ejecutivo_id: config.defaultUserId || undefined,
        });
        const savedClient: Client = await this.clientRepository.save(newClient) as unknown as Client;
        linkedClientId = savedClient.id;
      }

      conversation = this.conversationRepository.create({
        channel,
        externalId,
        clientName: clientNickname,
        clientId: linkedClientId,
        assignedUserId: config.defaultUserId,
        botActive: true,
        channelConfigId: channelConfigId || null,
        lastCustomerMessageAt: new Date(),
      });
      conversation = await this.conversationRepository.save(conversation);
    } else {
      if (
        (conversation.clientName === 'Usuario de Facebook' || conversation.clientName === 'Usuario de Instagram' || !conversation.clientName) &&
        clientNickname &&
        clientNickname !== 'Usuario de Facebook' &&
        clientNickname !== 'Usuario de Instagram'
      ) {
        conversation.clientName = clientNickname;
        await this.conversationRepository.save(conversation);
        if (conversation.clientId) {
          await this.clientRepository.update(conversation.clientId, { nombre: clientNickname });
        }
      }

      // Si es webchat y recibimos datos de contacto del visitante, enriquecer el cliente y la conversación
      if (channel === 'webchat') {
        let needsSave = false;
        if (channelConfigId && !conversation.channelConfigId) {
          conversation.channelConfigId = channelConfigId;
          needsSave = true;
        }

        if (clientNickname && !clientNickname.toLowerCase().includes('visitante') && conversation.clientName !== clientNickname) {
          conversation.clientName = clientNickname;
          needsSave = true;
        }

        if (conversation.clientId && contactInfo) {
          const existingClient = await this.clientRepository.findOne({ where: { id: conversation.clientId } }).catch(() => null);
          if (existingClient) {
            const updates: Partial<Client> = {};
            if (contactInfo.email && (!existingClient.correo || !existingClient.correo.trim())) {
              updates.correo = contactInfo.email.trim().toLowerCase();
            }
            if (contactInfo.phone && (!existingClient.telefono || !existingClient.telefono.trim())) {
              updates.telefono = contactInfo.phone.trim();
            }
            const isPlaceholder = !existingClient.nombre || /^(visitante|prospecto|contacto)\b/i.test(existingClient.nombre.trim());
            if (clientNickname && !clientNickname.toLowerCase().includes('visitante') && isPlaceholder) {
              updates.nombre = clientNickname.trim();
            }
            if (Object.keys(updates).length > 0) {
              await this.clientRepository.update(conversation.clientId, updates).catch(() => null);
            }
          }
        }

        if (needsSave) {
          await this.conversationRepository.save(conversation);
        }
      }
    }

    // 2. Guardar mensaje entrante del cliente
    const incomingMessage = this.messageRepository.create({
      conversationId: conversation.id,
      sender: 'contact',
      content: text,
      status: 'delivered',
      messageType: messageType || 'text',
      externalMessageId: externalMessageId || null,
      mediaUrl: mediaUrl || null,
      mediaMimeType: mediaMimeType || null,
      mediaDuration: mediaDuration || null,
    });
    const savedIncoming = await this.messageRepository.save(incomingMessage);
    this.gateway.emitMessage(savedIncoming);

    // Actualizar timestamp y ventana de 24h/23h del cliente
    conversation.lastCustomerMessageAt = new Date();
    conversation.updatedAt = new Date();
    await this.conversationRepository.save(conversation);

    // 3. Si el bot está activo y no se solicitó omitir IA, programar el procesamiento con Debounce de 7 segundos
    if (conversation.botActive && !options?.skipAiReply) {
      this.scheduleAiReplyDebounce(conversation.id);
    }

    return savedIncoming;
  }

  /**
   * Programa la respuesta de la IA con una ventana de espera (Debounce) de 7 segundos.
   * Si el cliente envía otro mensaje dentro de los 7s, el temporizador se reinicia.
   */
  private scheduleAiReplyDebounce(conversationId: string) {
    const tenantSchema = TenantContextService.getTenantSchema();
    const existingTimer = this.aiDebounceTimers.get(conversationId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.logger.log(`[DEBOUNCE 7s] Mensaje consecutivo recibido en chat ${conversationId}. Reiniciando temporizador de 7s...`);
    } else {
      this.logger.log(`[DEBOUNCE 7s] Iniciando ventana de espera de 7s para chat ${conversationId}...`);
    }

    const timer = setTimeout(async () => {
      this.aiDebounceTimers.delete(conversationId);
      this.logger.log(`[DEBOUNCE 7s EXPIRED] Ejecutando IA para chat ${conversationId} tras 7s de inactividad.`);
      await TenantContextService.run({ tenantSchema }, async () => {
        await this.triggerAiReplyById(conversationId);
      });
    }, 7000);

    this.aiDebounceTimers.set(conversationId, timer);
  }

  /**
   * Ejecuta el procesamiento de respuesta de IA obteniendo la conversación e historial actualizado.
   */
  private async triggerAiReplyById(conversationId: string) {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation || !conversation.botActive) {
      this.logger.log(`[DEBOUNCE] Chat ${conversationId} deshabilitado o no encontrado. Cancelando respuesta.`);
      return;
    }

    const lastContactMessage = await this.messageRepository.findOne({
      where: {
        conversationId,
        sender: 'contact',
        messageType: Not('audio_unsupported'),
      },
      order: { createdAt: 'DESC' },
    });

    if (
      !lastContactMessage ||
      !lastContactMessage.content ||
      lastContactMessage.content.startsWith('[Nota de voz')
    ) {
      return;
    }

    await this.triggerAiReply(conversation, lastContactMessage.content);
  }

  /**
   * Ejecuta el razonamiento del Agente IA en segundo plano y responde.
   */
  private async triggerAiReply(conversation: Conversation, text: string) {
    try {
      const result = await this.aiAgentService.processIncomingMessage(conversation, text);
      const { reply, route, isHandedOff } = result;

      // ── Bloqueo por suscripción: no enviar mensaje, solo notificación in-app y correo ──
      if (route === 'subscription_blocked') {
        const subscriptionCode = (result as any).subscriptionCode || 'SUBSCRIPTION_ERROR';
        const subscriptionPayload = (result as any).subscriptionPayload || {};

        let notifTitle = 'Límite de Suscripción Alcanzado';
        let notifMessage = 'El asistente de IA no pudo procesar un mensaje entrante porque se alcanzó un límite de la suscripción.';

        if (subscriptionCode === 'TOKENS_LIMIT_EXCEEDED') {
          const used = subscriptionPayload.tokens_used?.toLocaleString() || '—';
          const limit = subscriptionPayload.tokens_limit?.toLocaleString() || '—';
          notifTitle = 'Límite de Tokens de IA Alcanzado';
          notifMessage = `Se ha alcanzado el límite de tokens de IA del plan actual (${used} / ${limit} tokens). Los mensajes entrantes no serán procesados por la IA hasta que se renueve o amplíe la suscripción.`;
        } else if (subscriptionCode === 'SUBSCRIPTION_EXPIRED') {
          notifTitle = 'Suscripción Expirada';
          notifMessage = 'La suscripción de la organización ha expirado. Los mensajes entrantes no serán procesados por la IA hasta que se renueve el plan.';
        } else if (subscriptionCode === 'PLAN_NOT_ASSIGNED') {
          notifTitle = 'Plan No Asignado';
          notifMessage = 'La organización no cuenta con un plan de suscripción asignado. Los mensajes entrantes no serán procesados por la IA.';
        }

        // Notificar a TODOS los administradores del tenant vía notificación in-app + correo
        const adminUsers = await this.userRepository.find({ where: { role: Role.Admin, isActive: true } });
        for (const admin of adminUsers) {
          this.eventEmitter.emit(NOTIFICATION_EVENTS.CREATE_AND_SEND, {
            userId: admin.id,
            title: notifTitle,
            message: notifMessage,
            type: 'subscription_limit',
            entityId: undefined,
            sendEmail: true,
          });
        }

        this.logger.warn(`[Subscription] Notificación enviada a ${adminUsers.length} admin(s) del tenant por bloqueo de IA (${subscriptionCode}).`);
        return; // No enviar nada al chat
      }

      if (reply && reply.trim() !== '') {
        const botMessage = this.messageRepository.create({
          conversationId: conversation.id,
          sender: 'agent',
          content: reply,
          status: 'pending',
          messageType: 'text',
        });
        const savedBot = await this.messageRepository.save(botMessage);
        
        // Envío real o simulado inteligente
        try {
          await this.sendOutboundMessage(conversation, reply, savedBot);
        } catch (botOutboundErr: any) {
          this.logger.warn(`No se pudo entregar respuesta del bot a Meta: ${botOutboundErr.message}`);
        }

        const fullBotMessage = await this.messageRepository.findOne({
          where: { id: savedBot.id },
          relations: ['conversation'],
        });

        this.gateway.emitMessage(fullBotMessage || savedBot);

        // Actualizar timestamp
        conversation.updatedAt = new Date();
        await this.conversationRepository.save(conversation);
      }

      // Si la IA identificó una derivación a ejecutivo especializado o soporte
      if (isHandedOff) {
        this.logger.log(`Derivación a ejecutivo especializado solicitada en chat ${conversation.id}. Deshabilitando Bot IA...`);

        // 1. Deshabilitar bot en la conversación
        conversation.botActive = false;
        conversation.updatedAt = new Date();
        await this.conversationRepository.save(conversation);

        // 2. Emitir evento de cambio de estado del bot por WebSocket
        this.gateway.emitBotStatusChanged(conversation.id, false);

        // 3. Crear mensaje de auditoría de sistema
        const systemMsg = this.messageRepository.create({
          conversationId: conversation.id,
          sender: 'system',
          content: 'El bot de IA se deshabilitó automáticamente al derivar la conversación con un ejecutivo especializado.',
        });
        const savedSys = await this.messageRepository.save(systemMsg);
        this.gateway.emitMessage(savedSys);

        // 4. Notificar al ejecutivo asignado (o a los administradores si está sin asignar)
        const clientName = conversation.client 
          ? `${conversation.client.nombre || ''} ${conversation.client.apellido || ''}`.trim() 
          : (conversation.clientName || conversation.externalId || 'Contacto');

        const notificationTitle = 'Derivación de Chat: Ejecutivo Especializado';
        const notificationMessage = `El cliente ${clientName} ha sido derivado en el chat para recibir atención de un ejecutivo especializado.`;

        if (conversation.assignedUserId) {
          this.eventEmitter.emit(NOTIFICATION_EVENTS.CREATE_AND_SEND, {
            userId: conversation.assignedUserId,
            title: notificationTitle,
            message: notificationMessage,
            type: 'conversation_escalated',
            entityId: conversation.id,
            sendEmail: true,
          });
        } else {
          // Notificar a administradores si no hay un ejecutivo asignado
          const adminUsers = await this.userRepository.find({ where: { role: Role.Admin, isActive: true } });
          for (const admin of adminUsers) {
            this.eventEmitter.emit(NOTIFICATION_EVENTS.CREATE_AND_SEND, {
              userId: admin.id,
              title: notificationTitle,
              message: notificationMessage,
              type: 'conversation_escalated',
              entityId: conversation.id,
              sendEmail: false,
            });
          }
        }
      }
    } catch (err) {
      this.logger.error(`Error en respuesta automática de IA para chat ${conversation.id}:`, err);
    }
  }

  /**
   * Envía un mensaje manual (intervención humana) desde la plataforma.
   */
  async sendManualMessage(conversationId: string, senderUserId: string, content: string): Promise<Message> {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation) {
      throw new NotFoundException('Conversación no encontrada.');
    }

    // Validar ventana de atención de seguridad si el canal es WhatsApp
    if (conversation.channel === 'whatsapp') {
      const isWindowOpen = conversation.isCustomerWindowActive(WHATSAPP_WINDOW_HOURS_MARGIN);
      if (!isWindowOpen) {
        throw new BadRequestException({
          message: `La ventana de atención de WhatsApp ha expirado (límite de seguridad de ${WHATSAPP_WINDOW_HOURS_MARGIN} horas alcanzado). Para contactar a este cliente debes enviar una plantilla pre-aprobada por Meta.`,
          code: 'WHATSAPP_24H_WINDOW_EXPIRED',
          lastCustomerMessageAt: conversation.lastCustomerMessageAt,
          safetyHoursMargin: WHATSAPP_WINDOW_HOURS_MARGIN,
        });
      }
    }

    // Cancelar cualquier respuesta de IA pendiente por debounce si el ejecutivo interviene
    if (this.aiDebounceTimers.has(conversationId)) {
      clearTimeout(this.aiDebounceTimers.get(conversationId));
      this.aiDebounceTimers.delete(conversationId);
      this.logger.log(`[DEBOUNCE CANCELLED] Intervención humana manual en chat ${conversationId}. Temporizador cancelado.`);
    }

    // Validar si el senderUserId existe en el esquema del tenant
    let validSenderUserId: string | null = null;
    if (senderUserId) {
      const userExists = await this.userRepository.findOne({ where: { id: senderUserId } });
      if (userExists) validSenderUserId = senderUserId;
    }

    // Guardar el mensaje manual
    const manualMessage = this.messageRepository.create({
      conversationId,
      sender: 'user', // Identifica intervención humana del ejecutivo
      senderUserId: validSenderUserId,
      content,
      status: 'pending',
      messageType: 'text',
    });
    const saved = await this.messageRepository.save(manualMessage);

    // Cargar relaciones para emitir perfil del usuario emisor
    const fullMessage = await this.messageRepository.findOne({
      where: { id: saved.id },
      relations: ['senderUser'],
    });
    if (fullMessage) this.sanitizeMessageForResponse(fullMessage);

    this.gateway.emitMessage(fullMessage || saved);

    // Envío real o simulado inteligente
    try {
      await this.sendOutboundMessage(conversation, content, fullMessage || saved);
    } catch (sendErr: any) {
      this.logger.warn(`Mensaje manual guardado pero falló la entrega en Meta: ${sendErr.message}`);
      throw new BadRequestException(`El mensaje no pudo ser entregado por Meta (${conversation.channel}): ${sendErr.message}`);
    }

    // Actualizar timestamp
    conversation.updatedAt = new Date();
    await this.conversationRepository.save(conversation);

    return fullMessage || saved;
  }

  /**
   * Envía una plantilla de mensaje oficial aprobada por Meta por WhatsApp.
   * Permite reabrir o iniciar conversaciones fuera de la ventana de 24/23 horas.
   */
  async sendTemplateMessage(
    conversationId: string,
    senderUserId: string,
    dto: SendTemplateMessageDto,
  ): Promise<Message> {
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelConfig', 'client', 'client.company', 'client.ejecutivo', 'assignedUser'],
    });
    if (!conversation) {
      throw new NotFoundException('Conversación no encontrada.');
    }

    if (conversation.channel !== 'whatsapp') {
      throw new BadRequestException('El envío de plantillas de mensajes oficiales solo está disponible para el canal de WhatsApp.');
    }

    let channelConfig = conversation.channelConfig;
    if (!channelConfig && conversation.channelConfigId) {
      channelConfig = await this.channelConfigRepository.findOne({ where: { id: conversation.channelConfigId } });
    }
    if (!channelConfig) {
      channelConfig = await this.channelConfigRepository.findOne({
        where: { channel: 'whatsapp', isActive: true },
      });
    }

    if (!channelConfig || !channelConfig.accessToken || !channelConfig.phoneNumberId) {
      throw new BadRequestException('La configuración del canal WhatsApp no tiene configurado phoneNumberId o accessToken.');
    }

    const { externalId } = conversation;
    const phoneId = channelConfig.phoneNumberId;
    const token = channelConfig.accessToken;

    const url = `https://graph.facebook.com/v19.0/${phoneId}/messages`;
    const payload: any = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: externalId,
      type: 'template',
      template: {
        name: dto.templateName,
        language: {
          code: dto.languageCode || 'es',
        },
      },
    };

    if (dto.components && Array.isArray(dto.components) && dto.components.length > 0) {
      // Sanitizar parámetros para que Meta no rechace con error 100 si algún parámetro de texto viaja vacío ""
      payload.template.components = dto.components.map((comp: any) => {
        if (comp.parameters && Array.isArray(comp.parameters)) {
          return {
            ...comp,
            parameters: comp.parameters.map((p: any) => {
              if (p.type === 'text' && (!p.text || !p.text.trim())) {
                return { ...p, text: ' ' };
              }
              return p;
            }),
          };
        }
        return comp;
      });
    } else {
      // Auto-construir parámetros para las variables {{1}}, {{2}}, {{3}} si no se enviaron explícitamente
      const tpl = await this.whatsAppTemplateRepository.findOne({
        where: { name: dto.templateName, isBase: true },
      });
      if (tpl && tpl.bodyText) {
        const matches = tpl.bodyText.match(/\{\{(\d+)\}\}/g) || [];
        const varNumbers = Array.from(new Set(matches.map(m => parseInt(m.replace(/\D/g, ''), 10)))).sort((a, b) => a - b);
        if (varNumbers.length > 0) {
          // Obtener o enlazar el contacto si no estaba cargado
          let client = conversation.client;
          if (!client && conversation.externalId) {
            client = await this.clientRepository.findOne({
              where: { telefono: conversation.externalId },
              relations: ['company', 'ejecutivo'],
            });
            if (client && !conversation.clientId) {
              conversation.clientId = client.id;
              await this.conversationRepository.save(conversation);
            }
          }

          // {{1}}: Nombre del contacto
          const clientName = client
            ? `${client.nombre || ''} ${client.apellido || ''}`.trim() || conversation.clientName
            : conversation.clientName;

          // {{2}}: Nombre de la empresa relacionada al contacto (vacío si no tiene relación)
          const contactCompanyName = client?.company?.nombre || client?.empresa || '';

          // {{3}}: Nombre del asesor / agente
          let senderName = 'Asesor';
          if (senderUserId) {
            const sender = await this.userRepository.findOne({ where: { id: senderUserId } });
            if (sender?.username) senderName = sender.username;
          }
          const agentName = client?.ejecutivo?.username || conversation.assignedUser?.username || senderName;

          const parameters = varNumbers.map(n => {
            if (n === 1) return { type: 'text', text: clientName || 'Cliente' };
            if (n === 2) {
              // Si no hay empresa relacionada, se envía vacío (' ' para no romper la regla de Meta de texto no-vacío)
              return { type: 'text', text: contactCompanyName && contactCompanyName.trim() ? contactCompanyName.trim() : ' ' };
            }
            return { type: 'text', text: agentName || 'Asesor' };
          });
          payload.template.components = [
            {
              type: 'body',
              parameters,
            },
          ];
        }
      }
    }

    let metaResult: any;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      metaResult = await res.json().catch(() => ({}));

      if (!res.ok) {
        const errorDetail = metaResult?.error?.message || JSON.stringify(metaResult);
        this.logger.error(`Error enviando plantilla WhatsApp a ${externalId}: ${errorDetail}`);
        throw new BadRequestException(`Meta WhatsApp Template error: ${errorDetail}`);
      }
    } catch (fetchErr: any) {
      if (fetchErr instanceof BadRequestException) throw fetchErr;
      throw new BadRequestException(`Error de conexión al enviar plantilla a Meta: ${fetchErr.message}`);
    }

    const wamid = metaResult?.messages?.[0]?.id || null;

    // Validar senderUserId
    let validSenderUserId: string | null = null;
    if (senderUserId) {
      const userExists = await this.userRepository.findOne({ where: { id: senderUserId } });
      if (userExists) validSenderUserId = senderUserId;
    }

    // Determinar el contenido real y legible de la plantilla para el chat
    let renderedContent = dto.content?.trim() || '';

    if (!renderedContent) {
      let tpl = await this.whatsAppTemplateRepository.findOne({
        where: { name: dto.templateName },
      });
      if (!tpl) {
        tpl = await this.whatsAppTemplateRepository.findOne({
          where: { isBase: true },
        });
      }

      const rawBody = tpl?.bodyText || WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY;
      let bodyText = rawBody;

      const bodyComp = payload.template?.components?.find(
        (c: any) => c.type?.toLowerCase() === 'body',
      );
      const bodyParams = bodyComp?.parameters || [];

      if (Array.isArray(bodyParams) && bodyParams.length > 0) {
        bodyParams.forEach((param: any, idx: number) => {
          const varPattern = new RegExp(`\\{\\{${idx + 1}\\}\\}`, 'g');
          const val = param.text ? param.text.trim() : '';
          bodyText = bodyText.replace(varPattern, val);
        });
      }

      if (tpl?.headerText && tpl.headerText.trim()) {
        renderedContent = `*${tpl.headerText.trim()}*\n\n${bodyText}`;
      } else {
        renderedContent = bodyText;
      }

      if (tpl?.footerText && tpl.footerText.trim()) {
        renderedContent = `${renderedContent}\n\n_${tpl.footerText.trim()}_`;
      }
    }

    const templateMessage = this.messageRepository.create({
      conversationId,
      sender: 'user',
      senderUserId: validSenderUserId,
      content: renderedContent || `📄 [Plantilla WhatsApp: ${dto.templateName}]`,
      status: 'sent',
      messageType: 'template',
      externalMessageId: wamid,
    });

    const saved = await this.messageRepository.save(templateMessage);

    const fullMessage = await this.messageRepository.findOne({
      where: { id: saved.id },
      relations: ['senderUser'],
    });
    if (fullMessage) this.sanitizeMessageForResponse(fullMessage);

    this.gateway.emitMessage(fullMessage || saved);

    conversation.updatedAt = new Date();
    await this.conversationRepository.save(conversation);

    this.logger.log(`[REAL WHATSAPP TEMPLATE] Plantilla '${dto.templateName}' enviada con éxito a ${externalId} (wamid: ${wamid})`);
    return fullMessage || saved;
  }

  /**
   * Consulta la plantilla base aprobada para la conversación activa.
   * Si allTemplates es true, consulta el catálogo completo de plantillas aprobadas en Meta.
   */
  async getWhatsAppTemplates(
    conversationId?: string,
    allTemplates: boolean = false,
    explicitChannelConfigId?: string,
  ): Promise<any[]> {
    let channelConfig: ChannelConfig | null = null;

    if (explicitChannelConfigId) {
      channelConfig = await this.channelConfigRepository.findOne({ where: { id: explicitChannelConfigId } });
    } else if (conversationId) {
      const conv = await this.conversationRepository.findOne({ where: { id: conversationId } });
      if (conv && conv.channelConfigId) {
        channelConfig = await this.channelConfigRepository.findOne({ where: { id: conv.channelConfigId } });
      }
    }

    if (!channelConfig) {
      channelConfig = await this.channelConfigRepository.findOne({
        where: { channel: 'whatsapp', isActive: true },
      });
    }

    if (!channelConfig) {
      throw new NotFoundException('No se encontró una configuración activa para el canal WhatsApp.');
    }

    const wabaId = channelConfig.accountId;
    const token = channelConfig.accessToken;

    if (!wabaId || !token) {
      throw new BadRequestException('El canal WhatsApp no tiene configurado el WhatsApp Business Account ID (accountId) o el accessToken.');
    }

    // Si NO se solicitan todas las plantillas, retornar ÚNICAMENTE la plantilla base configurada
    if (!allTemplates) {
      const baseTemplate = await this.whatsAppTemplateRepository.findOne({
        where: { channelConfigId: channelConfig.id, isBase: true },
      });

      if (baseTemplate) {
        // Si tiene templateId oficial en Meta, consultar datos actualizados de esa plantilla en Meta
        if (baseTemplate.templateId) {
          try {
            const metaRes = await fetch(`https://graph.facebook.com/v19.0/${baseTemplate.templateId}`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            const metaData = await metaRes.json().catch(() => ({}));
            if (metaRes.ok && metaData.id) {
              return [
                {
                  id: metaData.id,
                  name: metaData.name || baseTemplate.name,
                  status: metaData.status || baseTemplate.status,
                  category: metaData.category || baseTemplate.category,
                  language: metaData.language || baseTemplate.language,
                  components: metaData.components || baseTemplate.components || [
                    { type: 'BODY', text: baseTemplate.bodyText || 'Hola {{1}}' },
                  ],
                  isBase: true,
                },
              ];
            }
          } catch (syncErr: any) {
            this.logger.warn(`No se pudo consultar la plantilla base en Meta (${baseTemplate.templateId}): ${syncErr.message}`);
          }
        }

        // Retornar la plantilla base almacenada localmente
        return [
          {
            id: baseTemplate.templateId || baseTemplate.id,
            name: baseTemplate.name,
            status: baseTemplate.status,
            category: baseTemplate.category,
            language: baseTemplate.language,
            components: baseTemplate.components || [
              { type: 'BODY', text: baseTemplate.bodyText || WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY },
            ],
            isBase: true,
          },
        ];
      }

      // Si aún no se ha configurado plantilla base, devolver la estructura base por defecto
      return [
        {
          id: null,
          name: WHATSAPP_BASE_TEMPLATE_NAME,
          status: 'APPROVED',
          category: 'MARKETING',
          language: 'es',
          components: [
            { type: 'BODY', text: WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY },
          ],
          isBase: true,
        },
      ];
    }

    // Si allTemplates === true, consultar todas las plantillas aprobadas de Meta
    const url = `https://graph.facebook.com/v19.0/${wabaId}/message_templates?status=APPROVED&limit=100`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new BadRequestException(`Error de Meta al consultar plantillas: ${data?.error?.message || JSON.stringify(data)}`);
      }

      return data.data || [];
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`No se pudieron obtener las plantillas de Meta: ${err.message}`);
    }
  }

  /**
   * Obtiene la plantilla base configurada para el canal de WhatsApp.
   * Si tiene templateId en Meta, consulta su estado en vivo para mantenerlo sincronizado.
   */
  async getBaseTemplate(channelConfigId?: string): Promise<any> {
    let query = this.whatsAppTemplateRepository.createQueryBuilder('t')
      .where('t.isBase = :isBase', { isBase: true });

    if (channelConfigId) {
      query.andWhere('t.channelConfigId = :channelConfigId', { channelConfigId });
    }

    let template = await query.getOne();

    // Obtener la configuración del canal para consultar a Meta si corresponde
    let channelConfig: ChannelConfig | null = null;
    if (channelConfigId) {
      channelConfig = await this.channelConfigRepository.findOne({ where: { id: channelConfigId } });
    }
    if (!channelConfig) {
      channelConfig = await this.channelConfigRepository.findOne({ where: { channel: 'whatsapp', isActive: true } });
    }

    // Si existe plantilla en base de datos con templateId de Meta, consultar estado y componentes en vivo
    if (template && template.templateId && channelConfig && channelConfig.accessToken) {
      try {
        const metaRes = await fetch(
          `https://graph.facebook.com/v19.0/${template.templateId}?fields=id,name,status,category,language,components`,
          {
            headers: {
              Authorization: `Bearer ${channelConfig.accessToken}`,
            },
          },
        );
        const metaData = await metaRes.json().catch(() => ({}));
        if (metaRes.ok && metaData) {
          let hasChanges = false;
          if (metaData.status && template.status !== metaData.status) {
            template.status = metaData.status;
            hasChanges = true;
          }
          if (metaData.category && template.category !== metaData.category) {
            template.category = metaData.category;
            hasChanges = true;
          }
          if (metaData.components && Array.isArray(metaData.components)) {
            template.components = metaData.components;
            const bodyComp = metaData.components.find((c: any) => c.type === 'BODY');
            const headerComp = metaData.components.find((c: any) => c.type === 'HEADER');
            const footerComp = metaData.components.find((c: any) => c.type === 'FOOTER');
            if (bodyComp?.text && template.bodyText !== bodyComp.text) {
              template.bodyText = bodyComp.text;
              hasChanges = true;
            }
            if (headerComp?.text !== undefined && template.headerText !== (headerComp?.text || null)) {
              template.headerText = headerComp?.text || null;
              hasChanges = true;
            }
            if (footerComp?.text !== undefined && template.footerText !== (footerComp?.text || null)) {
              template.footerText = footerComp?.text || null;
              hasChanges = true;
            }
          }
          if (hasChanges) {
            template.updatedAt = new Date();
            await this.whatsAppTemplateRepository.save(template);
          }
        }
      } catch (syncErr: any) {
        this.logger.warn(`No se pudo sincronizar el estado en vivo de la plantilla ${template.templateId}: ${syncErr.message}`);
      }
      return template;
    }

    // Si aún no tiene templateId en DB, verificar si ya fue creada previamente en Meta directamente
    if ((!template || !template.templateId) && channelConfig?.accountId && channelConfig?.accessToken) {
      try {
        const searchRes = await fetch(
          `https://graph.facebook.com/v19.0/${channelConfig.accountId}/message_templates?name=${WHATSAPP_BASE_TEMPLATE_NAME}`,
          { headers: { Authorization: `Bearer ${channelConfig.accessToken}` } },
        );
        const searchData = await searchRes.json().catch(() => ({}));
        const existingMeta = searchData?.data?.find((t: any) => t.name === WHATSAPP_BASE_TEMPLATE_NAME);
        if (existingMeta && existingMeta.id) {
          this.logger.log(`[BASE TEMPLATE SYNC] Plantilla '${WHATSAPP_BASE_TEMPLATE_NAME}' encontrada en Meta (${existingMeta.id}). Vinculando automáticamente...`);
          if (!template) {
            template = this.whatsAppTemplateRepository.create({
              channelConfigId: channelConfig.id,
              isBase: true,
            });
          }
          template.templateId = existingMeta.id;
          template.name = existingMeta.name || WHATSAPP_BASE_TEMPLATE_NAME;
          template.category = existingMeta.category || 'MARKETING';
          template.language = existingMeta.language || 'es';
          template.status = existingMeta.status || 'APPROVED';
          template.components = existingMeta.components || null;

          const bodyComp = existingMeta.components?.find((c: any) => c.type === 'BODY');
          const headerComp = existingMeta.components?.find((c: any) => c.type === 'HEADER');
          const footerComp = existingMeta.components?.find((c: any) => c.type === 'FOOTER');
          if (bodyComp?.text) template.bodyText = bodyComp.text;
          if (headerComp?.text) template.headerText = headerComp.text;
          if (footerComp?.text) template.footerText = footerComp.text;

          template.updatedAt = new Date();
          template = await this.whatsAppTemplateRepository.save(template);
          return template;
        }
      } catch (searchErr: any) {
        this.logger.warn(`No se pudo buscar plantilla preexistente en Meta: ${searchErr.message}`);
      }
    }

    if (template) {
      return template;
    }

    // Si aún no ha sido creada o configurada, devolver estructura inicial sugerida
    return {
      id: null,
      channelConfigId: channelConfig?.id || channelConfigId || null,
      templateId: null,
      name: WHATSAPP_BASE_TEMPLATE_NAME,
      category: 'MARKETING',
      language: 'es',
      bodyText: WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY,
      headerText: null,
      footerText: null,
      components: [
        {
          type: 'BODY',
          text: WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY,
        },
      ],
      status: 'DRAFT',
      isBase: true,
    };
  }

  /**
   * Crea o actualiza la plantilla base de WhatsApp con impacto directo e inmediato en Meta Graph API.
   */
  async upsertBaseTemplate(channelConfigId: string, dto: UpsertBaseTemplateDto): Promise<WhatsAppTemplate> {
    const channelConfig = await this.channelConfigRepository.findOne({ where: { id: channelConfigId } });
    if (!channelConfig) {
      throw new NotFoundException('Configuración de canal no encontrada.');
    }
    if (channelConfig.channel !== 'whatsapp') {
      throw new BadRequestException('Las plantillas oficiales de Meta solo aplican para el canal de WhatsApp.');
    }

    const wabaId = channelConfig.accountId;
    const token = channelConfig.accessToken;
    if (!wabaId || !token) {
      throw new BadRequestException('El canal no tiene configurado el accountId (WhatsApp Business Account ID) o el accessToken.');
    }

    // Buscar si ya existe la plantilla base en base de datos para este canal
    let baseTemplate = await this.whatsAppTemplateRepository.findOne({
      where: { channelConfigId, isBase: true },
    });

    // El nombre técnico de la plantilla base en Meta es estrictamente inmutable: 'crm_inicio_conversacion'
    const templateName = baseTemplate?.name || WHATSAPP_BASE_TEMPLATE_NAME;
    const language = baseTemplate?.language || 'es';
    const category = baseTemplate?.category || 'MARKETING';
    const bodyText = (dto.bodyText || WHATSAPP_BASE_TEMPLATE_DEFAULT_BODY).trim();

    // Construir estructura de componentes para Meta Graph API (solo header, body y footer permitidos)
    const components: any[] = [];
    if (dto.headerText && dto.headerText.trim()) {
      components.push({
        type: 'HEADER',
        format: 'TEXT',
        text: dto.headerText.trim(),
      });
    }

    // Detectar variables {{1}}, {{2}}, {{3}} y validar límites y correlatividad requerida por Meta
    const rawMatches = bodyText.match(/\{\{(\d+)\}\}/g) || [];
    const varNumbers = Array.from(new Set(rawMatches.map(m => parseInt(m.replace(/\D/g, ''), 10)))).sort((a, b) => a - b);

    if (varNumbers.some(n => n > 3)) {
      throw new BadRequestException(
        'La plantilla base solo admite un máximo de 3 variables: {{1}} (Cliente), {{2}} (Empresa/Canal) y {{3}} (Asesor).',
      );
    }

    for (let i = 0; i < varNumbers.length; i++) {
      if (varNumbers[i] !== i + 1) {
        throw new BadRequestException(
          `Las variables de Meta deben ser estrictamente correlativas empezando en {{1}} (ej. {{1}}, {{2}}, {{3}}). Falta la variable {{${i + 1}}}.`,
        );
      }
    }

    const bodyComponent: any = {
      type: 'BODY',
      text: bodyText,
    };
    if (varNumbers.length > 0) {
      const sampleNames: Record<number, string> = {
        1: 'Juan Pérez',
        2: 'TIBS Soluciones',
        3: 'Carlos Asesor',
      };
      const sampleValues = varNumbers.map(n => sampleNames[n]);
      bodyComponent.example = {
        body_text: [sampleValues],
      };
    }
    components.push(bodyComponent);

    if (dto.footerText && dto.footerText.trim()) {
      components.push({
        type: 'FOOTER',
        text: dto.footerText.trim(),
      });
    }

    // Si la plantilla no tiene templateId local, verificar si ya existe en Meta con ese nombre
    if (!baseTemplate?.templateId) {
      try {
        const searchRes = await fetch(`https://graph.facebook.com/v19.0/${wabaId}/message_templates?name=${templateName}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const searchData = await searchRes.json().catch(() => ({}));
        const existingMeta = searchData?.data?.find((t: any) => t.name === templateName);
        if (existingMeta && existingMeta.id) {
          this.logger.log(`[META TEMPLATE FOUND] Plantilla '${templateName}' ya existía en Meta con ID ${existingMeta.id}. Vinculando...`);
          if (!baseTemplate) {
            baseTemplate = this.whatsAppTemplateRepository.create({
              channelConfigId,
              isBase: true,
            });
          }
          baseTemplate.templateId = existingMeta.id;
          baseTemplate.language = existingMeta.language || language;
          baseTemplate.category = existingMeta.category || category;
          baseTemplate.status = existingMeta.status || 'APPROVED';
        }
      } catch (searchErr: any) {
        this.logger.warn(`Error buscando plantilla en Meta: ${searchErr.message}`);
      }
    }

    // Caso 1: La plantilla ya tiene un ID en Meta -> Actualizar componentes existentes en Meta
    if (baseTemplate && baseTemplate.templateId) {
      this.logger.log(`[META TEMPLATE UPDATE] Actualizando componentes (header, body, footer) de plantilla ${baseTemplate.templateId} en Meta...`);
      const updateUrl = `https://graph.facebook.com/v19.0/${baseTemplate.templateId}`;
      try {
        const res = await fetch(updateUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ components }),
        });

        const resData = await res.json().catch(() => ({}));
        if (!res.ok) {
          const metaErrorObj = resData?.error;
          const metaError =
            metaErrorObj?.error_user_msg ||
            metaErrorObj?.error_user_title ||
            metaErrorObj?.error_data?.details ||
            metaErrorObj?.message ||
            JSON.stringify(resData);
          this.logger.error(`Error de Meta al actualizar plantilla ${baseTemplate.templateId}: ${JSON.stringify(metaErrorObj || resData)}`);
          throw new BadRequestException(`Meta Graph API error al actualizar plantilla: ${metaError}`);
        }

        baseTemplate.bodyText = bodyText;
        baseTemplate.headerText = dto.headerText?.trim() || null;
        baseTemplate.footerText = dto.footerText?.trim() || null;
        baseTemplate.components = components;
        baseTemplate.category = category;
        baseTemplate.language = baseTemplate.language || language;
        baseTemplate.status = 'APPROVED'; // Si es UTILITY suele mantenerse aprobada o pasar a revisión
        baseTemplate.updatedAt = new Date();

        return await this.whatsAppTemplateRepository.save(baseTemplate);
      } catch (err: any) {
        if (err instanceof BadRequestException) throw err;
        throw new BadRequestException(`Error de conexión con Meta al actualizar plantilla: ${err.message}`);
      }
    }

    // Caso 2: Crear nueva plantilla en Meta
    this.logger.log(`[META TEMPLATE CREATE] Creando nueva plantilla '${templateName}' en WABA ${wabaId}...`);
    const createUrl = `https://graph.facebook.com/v19.0/${wabaId}/message_templates`;
    
    // Intentar primero con es_MX o es
    let targetLanguage = language;
    const payload = {
      name: templateName,
      category,
      language: targetLanguage,
      components,
    };

    try {
      let res = await fetch(createUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });

      let resData = await res.json().catch(() => ({}));

      // Si falla por idioma 'es', reintentar con 'es_MX'
      if (!res.ok && targetLanguage === 'es') {
        targetLanguage = 'es_MX';
        payload.language = targetLanguage;
        res = await fetch(createUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        });
        resData = await res.json().catch(() => ({}));
      }

      if (!res.ok) {
        const metaErrorObj = resData?.error;
        const metaError =
          metaErrorObj?.error_user_msg ||
          metaErrorObj?.error_user_title ||
          metaErrorObj?.error_data?.details ||
          metaErrorObj?.message ||
          JSON.stringify(resData);
        this.logger.error(`Error de Meta al crear plantilla ${templateName}: ${JSON.stringify(metaErrorObj || resData)}`);
        throw new BadRequestException(`Meta Graph API error al crear plantilla: ${metaError}`);
      }

      const metaTemplateId = resData.id;
      const metaStatus = resData.status || 'APPROVED';

      if (!baseTemplate) {
        baseTemplate = this.whatsAppTemplateRepository.create({
          channelConfigId,
          isBase: true,
        });
      }

      baseTemplate.templateId = metaTemplateId;
      baseTemplate.name = templateName;
      baseTemplate.category = category;
      baseTemplate.language = targetLanguage;
      baseTemplate.bodyText = bodyText;
      baseTemplate.headerText = dto.headerText?.trim() || null;
      baseTemplate.footerText = dto.footerText?.trim() || null;
      baseTemplate.components = components;
      baseTemplate.status = metaStatus;
      baseTemplate.isBase = true;
      baseTemplate.updatedAt = new Date();

      return await this.whatsAppTemplateRepository.save(baseTemplate);
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`Error de conexión con Meta al crear plantilla: ${err.message}`);
    }
  }

  /**
   * Designa una plantilla preexistente aprobada en Meta como la plantilla base de inicio.
   */
  async selectExistingAsBaseTemplate(channelConfigId: string, dto: SelectExistingBaseTemplateDto): Promise<WhatsAppTemplate> {
    const channelConfig = await this.channelConfigRepository.findOne({ where: { id: channelConfigId } });
    if (!channelConfig) {
      throw new NotFoundException('Configuración de canal no encontrada.');
    }

    // Desactivar cualquier plantilla base previa de este canal
    await this.whatsAppTemplateRepository.update(
      { channelConfigId, isBase: true },
      { isBase: false, updatedAt: new Date() },
    );

    let template = await this.whatsAppTemplateRepository.findOne({
      where: { channelConfigId, name: dto.templateName },
    });

    if (!template) {
      template = this.whatsAppTemplateRepository.create({
        channelConfigId,
        name: dto.templateName,
        templateId: dto.templateId || null,
        language: dto.language || 'es',
        category: dto.category || 'MARKETING',
        bodyText: dto.bodyText || 'Hola {{1}}',
        status: 'APPROVED',
        isBase: true,
      });
    } else {
      template.isBase = true;
      if (dto.templateId) template.templateId = dto.templateId;
      if (dto.bodyText) template.bodyText = dto.bodyText;
      if (dto.language) template.language = dto.language;
      if (dto.category) template.category = dto.category;
      template.updatedAt = new Date();
    }

    return this.whatsAppTemplateRepository.save(template);
  }

  /**
   * Obtiene la plantilla base configurada para la conversación activa.
   */
  async getConversationBaseTemplate(conversationId: string): Promise<any> {
    const conversation = await this.conversationRepository.findOne({
      where: { id: conversationId },
      relations: ['channelConfig', 'client', 'client.company', 'client.ejecutivo', 'assignedUser'],
    });
    if (!conversation) {
      throw new NotFoundException('Conversación no encontrada.');
    }

    if (conversation.channel !== 'whatsapp') {
      return null;
    }

    let client = conversation.client;
    if (!client && conversation.externalId) {
      client = await this.clientRepository.findOne({
        where: { telefono: conversation.externalId },
        relations: ['company', 'ejecutivo'],
      });
      if (client && !conversation.clientId) {
        conversation.clientId = client.id;
        await this.conversationRepository.save(conversation);
      }
    }

    let channelConfigId = conversation.channelConfigId;
    if (!channelConfigId) {
      const activeWhatsApp = await this.channelConfigRepository.findOne({
        where: { channel: 'whatsapp', isActive: true },
      });
      channelConfigId = activeWhatsApp?.id || null;
    }

    const baseTemplate = await this.getBaseTemplate(channelConfigId || undefined);
    if (!baseTemplate) return null;

    const clientName = client
      ? `${client.nombre || ''} ${client.apellido || ''}`.trim() || conversation.clientName
      : conversation.clientName;
    const contactCompanyName = client?.company?.nombre || client?.empresa || '';
    const agentName = client?.ejecutivo?.username || conversation.assignedUser?.username || 'Asesor';

    return {
      ...baseTemplate,
      resolvedVariables: {
        1: clientName || 'Cliente',
        2: contactCompanyName,
        3: agentName || 'Asesor',
      },
      contact: {
        id: client?.id || null,
        name: clientName,
        company: contactCompanyName,
        agent: agentName,
      },
    };
  }


  /**
   * Modifica el estatus de activación del Bot en una conversación.
   */
  async toggleBotStatus(conversationId: string, botActive: boolean, triggerUserId: string): Promise<Conversation> {
    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation) {
      throw new NotFoundException('Conversación no encontrada.');
    }

    conversation.botActive = botActive;
    const updated = await this.conversationRepository.save(conversation);

    // Obtener detalles del usuario que lo cambió en el esquema del tenant
    let validSenderUserId: string | null = null;
    let userName = 'Sistema';

    if (triggerUserId) {
      const user = await this.userRepository.findOne({ where: { id: triggerUserId } });
      if (user) {
        validSenderUserId = triggerUserId;
        userName = `${user.username}`;
      }
    }

    // Registrar mensaje de auditoría de sistema
    const auditMessage = this.messageRepository.create({
      conversationId,
      sender: 'system',
      senderUserId: validSenderUserId,
      content: `El bot ha sido ${botActive ? 'activado' : 'desactivado'} por el ejecutivo ${userName}.`,
    });
    const savedAudit = await this.messageRepository.save(auditMessage);
    const fullAudit = await this.messageRepository.findOne({
      where: { id: savedAudit.id },
      relations: ['senderUser'],
    });
    if (fullAudit) this.sanitizeMessageForResponse(fullAudit);

    // Notificar en tiempo real
    this.gateway.emitBotStatusChanged(conversationId, botActive);
    this.gateway.emitMessage(fullAudit!);

    if (updated.assignedUser) {
      updated.assignedUser = this.sanitizeUserForResponse(updated.assignedUser);
    }
    return updated;
  }


  /**
   * Reasigna la conversación a otro ejecutivo.
   */
  async assignUser(conversationId: string, assignedUserId: string | null, triggerUserId: string): Promise<Conversation> {

    const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
    if (!conversation) {
      throw new NotFoundException('Conversación no encontrada.');
    }

    const cleanTargetId = (assignedUserId && assignedUserId.trim().length > 0) ? assignedUserId.trim() : null;

    // Regla de Negocio: Una conversación asignada previa no puede volver a quedar sin asignación
    if (conversation.assignedUserId && !cleanTargetId) {
      throw new BadRequestException('Una conversación asignada previamente no puede quedar sin ejecutivo asignado.');
    }

    let previousUser: any = conversation.assignedUserId 
      ? await this.userRepository.findOne({ where: { id: conversation.assignedUserId } })
      : null;
    if (conversation.assignedUserId && !previousUser) {
      try {
        const pUsers = await this.conversationRepository.manager.query(
          `SELECT id, username, email, role, "isActive" FROM public.users WHERE id::text = $1 OR LOWER(username) = LOWER($1)`,
          [conversation.assignedUserId]
        );
        if (pUsers && pUsers.length > 0) previousUser = pUsers[0];
      } catch (err) {}
    }

    let newUser: any = null;
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';

    if (cleanTargetId) {
      newUser = await this.userRepository.findOne({ where: { id: cleanTargetId } });
      if (!newUser) {
        newUser = await this.userRepository.createQueryBuilder('u')
          .where('u.id::text = :id OR LOWER(u.username) = LOWER(:id)', { id: cleanTargetId })
          .getOne();
      }

      if (tenantSchema !== 'public') {
        const isSuper = newUser && (newUser.role === 'superadmin' || (newUser as any).role === 'SuperAdmin');
        if (isSuper) {
          throw new BadRequestException('Los usuarios SuperAdmin solo se pueden asignar en la Organización Global (public).');
        }
      } else if (!newUser) {
        try {
          const publicUsers = await this.conversationRepository.manager.query(
            `SELECT id, username, email, password, role, "isActive" FROM public.users WHERE id::text = $1 OR LOWER(username) = LOWER($1)`,
            [cleanTargetId]
          );
          if (publicUsers && publicUsers.length > 0) {
            const pubUser = publicUsers[0];
            await this.conversationRepository.manager.query(
              `INSERT INTO users (id, username, email, password, role, "isActive") 
               VALUES ($1, $2, $3, $4, $5, $6) 
               ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, email = EXCLUDED.email, role = EXCLUDED.role, "isActive" = EXCLUDED."isActive"`,
              [pubUser.id, pubUser.username, pubUser.email, pubUser.password || 'system_synced', pubUser.role || 'superadmin', pubUser.isActive ?? true]
            );
            newUser = await this.userRepository.findOne({ where: { id: pubUser.id } }) || pubUser;
          }
        } catch (err) {
          this.logger.warn(`No se pudo sincronizar usuario global de public.users a la tabla local: ${err.message}`);
        }
      }
    }


    if (cleanTargetId && !newUser) {
      this.logger.error(`[assignUser] No se encontró usuario en ningún esquema para target: '${cleanTargetId}'`);
      throw new NotFoundException(`El usuario con ID o nombre '${cleanTargetId}' no existe en el sistema.`);
    }

    if (newUser && newUser.isActive === false) {
      throw new BadRequestException(`El usuario "${newUser.username}" se encuentra inactivo y no puede ser asignado.`);
    }

    const finalTargetId = newUser ? newUser.id : cleanTargetId;

    // Sincronizar triggerUser a la tabla de usuarios local si es SuperAdmin global
    if (triggerUserId) {
      const localTrigger = await this.userRepository.findOne({ where: { id: triggerUserId } });
      if (!localTrigger) {
        try {
          const pubTriggers = await this.conversationRepository.manager.query(
            `SELECT id, username, email, password, role, "isActive" FROM public.users WHERE id::text = $1 OR LOWER(username) = LOWER($1)`,
            [triggerUserId]
          );
          if (pubTriggers && pubTriggers.length > 0) {
            const pubT = pubTriggers[0];
            await this.conversationRepository.manager.query(
              `INSERT INTO users (id, username, email, password, role, "isActive") 
               VALUES ($1, $2, $3, $4, $5, $6) 
               ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, email = EXCLUDED.email, role = EXCLUDED.role, "isActive" = EXCLUDED."isActive"`,
              [pubT.id, pubT.username, pubT.email, pubT.password || 'system_synced', pubT.role || 'superadmin', pubT.isActive ?? true]
            );
          }
        } catch (err) {}
      }
    }



    const triggerUser = triggerUserId
      ? await this.userRepository.findOne({ where: { id: triggerUserId } })
      : null;
    const triggerUserName = triggerUser ? triggerUser.username : 'Sistema';

    conversation.assignedUserId = finalTargetId;
    conversation.assignedUser = this.sanitizeUserForResponse(newUser);
    const updated = await this.conversationRepository.save(conversation);
    if (updated.assignedUser) {
      updated.assignedUser = this.sanitizeUserForResponse(updated.assignedUser);
    }




    // Registrar mensaje de auditoría de sistema si hubo cambio de estado real
    let auditContent: string | null = null;
    if (newUser) {
      auditContent = previousUser
        ? `Conversación reasignada de ${previousUser.username} a ${newUser.username} por ${triggerUserName}.`
        : `Conversación asignada a ${newUser.username} por ${triggerUserName}.`;
    } else if (previousUser) {
      auditContent = `Conversación desasignada de ${previousUser.username} por ${triggerUserName}.`;
    }

    if (auditContent) {
      const auditMessage = this.messageRepository.create({
        conversationId,
        sender: 'system',
        senderUserId: triggerUser ? triggerUser.id : null,
        content: auditContent,
      });

      const savedAudit = await this.messageRepository.save(auditMessage);
      const fullAudit = await this.messageRepository.findOne({
        where: { id: savedAudit.id },
        relations: ['senderUser'],
      });
      if (fullAudit) this.sanitizeMessageForResponse(fullAudit);

      this.gateway.emitMessage(fullAudit!);
    }

    // Notificar en tiempo real cambio de asignación
    this.gateway.emitConversationAssigned(conversationId, conversation.assignedUserId);

    return updated;

  }

  // ── MÉTODOS CRUD DE CONFIGURACIÓN DE CANALES ───────────────────────────────

  async findChannels(): Promise<any[]> {
    const channels = await this.channelConfigRepository.find({ order: { createdAt: 'DESC' } });

    // 1. Recolectar páginas de Facebook administradas usando los tokens disponibles que cuenten con pages_show_list
    const knownFbPages = new Map<string, any>();
    for (const c of channels) {
      if (!c.accessToken) continue;
      try {
        const accUrl = `https://graph.facebook.com/v19.0/me/accounts?fields=name,id,picture{url},category,access_token&access_token=${c.accessToken}`;
        const accRes = await fetch(accUrl, { signal: AbortSignal.timeout(4000) });
        if (accRes.ok) {
          const accData: any = await accRes.json();
          if (Array.isArray(accData.data)) {
            for (const page of accData.data) {
              if (page.id) {
                knownFbPages.set(page.id, {
                  ...page,
                  profile_picture_url: page.picture?.data?.url || null,
                });
              }
            }
          }
        }
      } catch (err: any) {
        // Ignorar si el token no es de usuario/sistema o no tiene pages_show_list
      }
    }

    // 2. Identificar si hay canal de Facebook para resolver también Instagram vinculado
    const fbChannel = channels.find((c) => (c.channel || '').toLowerCase() === 'facebook' || (c.channel || '').toLowerCase() === 'messenger');
    let linkedIgFromFb: any = null;

    if (fbChannel && fbChannel.accessToken) {
      try {
        const targetId = fbChannel.accountId || 'me';
        const fbUrl = `https://graph.facebook.com/v19.0/${targetId}?fields=name,id,picture{url},instagram_business_account{id,username,name,profile_picture_url}&access_token=${fbChannel.accessToken}`;
        const res = await fetch(fbUrl, { signal: AbortSignal.timeout(4000) });
        if (res.ok) {
          const fbData: any = await res.json();
          if (fbData.instagram_business_account) {
            linkedIgFromFb = fbData.instagram_business_account;
          }
        }
      } catch (err: any) {
        this.logger.warn(`[findChannels] Error consultando FB page e Instagram vinculado: ${err.message}`);
      }
    }

    // 3. Enriquecer cada canal
    const enrichedChannels = await Promise.all(
      channels.map(async (channel) => {
        const metaInfo = await this.fetchMetaDetails(channel, linkedIgFromFb, knownFbPages);
        return {
          ...channel,
          igUsername: metaInfo.igUsername,
          fbPageName: metaInfo.fbPageName,
          waVerifiedName: metaInfo.waVerifiedName,
          metaProfileName: metaInfo.metaProfileName,
          metaDetails: metaInfo.metaDetails,
        };
      }),
    );

    return enrichedChannels;
  }

  private async fetchMetaDetails(
    channel: ChannelConfig,
    linkedIgFromFb?: any,
    knownFbPages?: Map<string, any>,
  ): Promise<{
    igUsername: string | null;
    fbPageName: string | null;
    waVerifiedName: string | null;
    metaProfileName: string | null;
    metaDetails: Record<string, any> | null;
  }> {
    const result = {
      igUsername: null as string | null,
      fbPageName: null as string | null,
      waVerifiedName: null as string | null,
      metaProfileName: null as string | null,
      metaDetails: null as Record<string, any> | null,
    };

    const ch = (channel.channel || '').toLowerCase();
    const token = channel.accessToken;

    try {
      if (ch === 'instagram') {
        // Prioridad 1: Si la Fan Page de Facebook conectada ya resolvió la cuenta de Instagram
        if (
          linkedIgFromFb &&
          (!channel.accountId || linkedIgFromFb.id === channel.accountId)
        ) {
          result.igUsername = linkedIgFromFb.username || null;
          result.metaProfileName = linkedIgFromFb.username ? `@${linkedIgFromFb.username}` : (linkedIgFromFb.name || null);
          result.metaDetails = linkedIgFromFb;
          return result;
        }

        // Prioridad 2: Consulta directa con el token del canal de Instagram
        if (token) {
          const targetId = channel.accountId || 'me';
          const url = `https://graph.facebook.com/v19.0/${targetId}?fields=username,name,profile_picture_url&access_token=${token}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            const data: any = await res.json();
            result.igUsername = data.username || null;
            result.metaProfileName = data.username ? `@${data.username}` : (data.name || null);
            result.metaDetails = data;
            return result;
          }
        }

        // Fallback: Si no coincidía el ID pero hay una cuenta vinculada en FB
        if (linkedIgFromFb) {
          result.igUsername = linkedIgFromFb.username || null;
          result.metaProfileName = linkedIgFromFb.username ? `@${linkedIgFromFb.username}` : (linkedIgFromFb.name || null);
          result.metaDetails = linkedIgFromFb;
          return result;
        }
      } else if (ch === 'facebook' || ch === 'messenger') {
        const targetId = channel.accountId;
        // Prioridad 1: Resolver desde knownFbPages (obtenido mediante pages_show_list en /me/accounts)
        if (targetId && knownFbPages?.has(targetId)) {
          const pageInfo = knownFbPages.get(targetId);
          result.fbPageName = pageInfo.name || null;
          result.metaProfileName = pageInfo.name || null;
          result.metaDetails = pageInfo;
        } else if (token) {
          // Prioridad 2: Consulta directa por Graph API
          const queryId = channel.accountId || 'me';
          const url = `https://graph.facebook.com/v19.0/${queryId}?fields=name,id,picture{url}&access_token=${token}`;
          const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            const data: any = await res.json();
            result.fbPageName = data.name || null;
            result.metaProfileName = data.name || null;
            result.metaDetails = {
              ...data,
              profile_picture_url: data.picture?.data?.url || null,
            };
          } else if (queryId !== 'me') {
            const fallbackRes = await fetch(
              `https://graph.facebook.com/v19.0/me?fields=name,id,picture{url}&access_token=${token}`,
              { signal: AbortSignal.timeout(4000) },
            );
            if (fallbackRes.ok) {
              const data: any = await fallbackRes.json();
              result.fbPageName = data.name || null;
              result.metaProfileName = data.name || null;
              result.metaDetails = {
                ...data,
                profile_picture_url: data.picture?.data?.url || null,
              };
            }
          }
        }

        // Prioridad 3: Fallback al nombre guardado en base de datos si Meta no devolvió nombre
        if (!result.fbPageName) {
          result.fbPageName = channel.name || null;
          result.metaProfileName = channel.name || null;
        }
      } else if (ch === 'whatsapp') {
        if (token) {
          if (channel.phoneNumberId) {
            const url = `https://graph.facebook.com/v19.0/${channel.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating,name_status&access_token=${token}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
              const data: any = await res.json();
              result.waVerifiedName = data.verified_name || null;
              result.metaProfileName = data.verified_name || data.display_phone_number || null;
              result.metaDetails = data;
            }
          } else if (channel.accountId) {
            const url = `https://graph.facebook.com/v19.0/${channel.accountId}?fields=name,id&access_token=${token}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
            if (res.ok) {
              const data: any = await res.json();
              result.waVerifiedName = data.name || null;
              result.metaProfileName = data.name || null;
              result.metaDetails = data;
            }
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `[findChannels] Error al obtener metadatos de Meta para canal ${channel.channel} (${channel.id}): ${err.message}`,
      );
    }

    return result;
  }

    /**
   * Verifica si un activo externo (accountId o phoneNumberId) ya se encuentra activo en otro tenant.
   * Regla de negocio: Un activo externo (Page ID de Facebook / WABA Phone Number ID / Instagram Account ID)
   * debe pertenecer a un solo tenant a la vez.
   */
  async checkAssetConflictInOtherTenants(
    channel: string,
    criteria: { accountId?: string | null; phoneNumberId?: string | null },
    currentTenantSchema: string,
  ): Promise<{ registered: boolean; otherTenantSchema?: string; otherTenantName?: string } | null> {
    const dbChannel = channel === 'messenger' ? 'facebook' : channel;
    const tenants: Array<{ schema_name: string; name: string }> = await this.channelConfigRepository.manager.query(
      `SELECT schema_name, name FROM public.tenants WHERE is_active = true AND schema_name != $1`,
      [currentTenantSchema],
    );

    for (const t of tenants) {
      try {
        let query = `SELECT id, name FROM "${t.schema_name}".channel_configs WHERE channel = $1 AND "isActive" = true`;
        const params: any[] = [dbChannel];

        if (criteria.phoneNumberId) {
          query += ` AND "phoneNumberId" = $2`;
          params.push(criteria.phoneNumberId);
        } else if (criteria.accountId) {
          query += ` AND "accountId" = $2`;
          params.push(criteria.accountId);
        } else {
          continue;
        }

        const res = await this.channelConfigRepository.manager.query(query, params);
        if (res && res.length > 0) {
          return {
            registered: true,
            otherTenantSchema: t.schema_name,
            otherTenantName: t.name || t.schema_name,
          };
        }
      } catch {
        // Ignorar esquemas sin tabla o inaccesibles
      }
    }

    return null;
  }

  async saveChannel(dto: Partial<ChannelConfig>): Promise<ChannelConfig> {
    const currentSchema = TenantContextService.getTenantSchema() || 'public';
    const targetChannel = (dto.channel === 'messenger') ? 'facebook' : (dto.channel || 'whatsapp');
    const targetAccountId = dto.accountId;
    const targetPhoneId = dto.phoneNumberId;

    if (dto.id) {
      const existing = await this.channelConfigRepository.findOne({ where: { id: dto.id } });
      if (!existing) throw new NotFoundException('Canal no encontrado');

      const checkAccountId = targetAccountId !== undefined ? targetAccountId : existing.accountId;
      const checkPhoneId = targetPhoneId !== undefined ? targetPhoneId : existing.phoneNumberId;
      const checkChannel = targetChannel || existing.channel;
      const willBeActive = dto.isActive !== undefined ? dto.isActive : existing.isActive;

      if (willBeActive && (checkAccountId || checkPhoneId)) {
        const conflict = await this.checkAssetConflictInOtherTenants(
          checkChannel,
          { accountId: checkAccountId || undefined, phoneNumberId: checkPhoneId || undefined },
          currentSchema,
        );
        if (conflict) {
          const identifier = checkPhoneId || checkAccountId;
          throw new ConflictException(
            `El activo externo (${identifier}) ya se encuentra vinculado y activo en otra empresa ("${conflict.otherTenantName}"). Un activo externo (Page ID de Facebook / WABA Phone Number ID / Instagram Account ID) debe pertenecer a un solo tenant a la vez. Desactívalo de la otra empresa antes de activarlo aquí.`,
          );
        }
      }

      Object.assign(existing, dto);
      return this.channelConfigRepository.save(existing);
    } else {
      if (dto.isActive !== false && (targetAccountId || targetPhoneId)) {
        const conflict = await this.checkAssetConflictInOtherTenants(
          targetChannel,
          { accountId: targetAccountId, phoneNumberId: targetPhoneId },
          currentSchema,
        );
        if (conflict) {
          const identifier = targetPhoneId || targetAccountId;
          throw new ConflictException(
            `El activo externo (${identifier}) ya se encuentra vinculado y activo en otra empresa ("${conflict.otherTenantName}"). Un activo externo (Page ID de Facebook / WABA Phone Number ID / Instagram Account ID) debe pertenecer a un solo tenant a la vez. Desactívalo de la otra empresa antes de registrarlo aquí.`,
          );
        }
      }

      const newConfig = this.channelConfigRepository.create(dto);
      return this.channelConfigRepository.save(newConfig);
    }
  }

  async deleteChannel(id: string): Promise<void> {
    const existing = await this.channelConfigRepository.findOne({ where: { id } });
    if (!existing) throw new NotFoundException('Canal no encontrado');
    await this.channelConfigRepository.remove(existing);
  }

  // ── VALIDACIÓN Y RECEPCIÓN DE WEBHOOKS DE META ─────────────────────────────

  async findTenantSchemaByChannelConfig(
    channel: string,
    criteria: { accountId?: string; phoneNumberId?: string }
  ): Promise<string | null> {
    const dbChannel = (channel === 'messenger') ? 'facebook' : channel;
    const tenants = await this.channelConfigRepository.manager.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    );

    for (const t of tenants) {
      const schema = t.schema_name;
      if (!schema || !TenantContextService.validateSchemaName(schema)) continue;
      try {
        let query = `SELECT id FROM "${schema}".channel_configs WHERE channel = $1 AND "isActive" = true`;
        const params: any[] = [dbChannel];

        if (criteria.accountId) {
          query += ` AND "accountId" = $2`;
          params.push(criteria.accountId);
        } else if (criteria.phoneNumberId) {
          query += ` AND "phoneNumberId" = $2`;
          params.push(criteria.phoneNumberId);
        } else {
          continue;
        }

        const res = await this.channelConfigRepository.manager.query(query, params);
        if (res && res.length > 0) {
          return schema;
        }
      } catch (err) {
        // En caso de que la tabla no exista en algún esquema
      }
    }
    return null;
  }

  async findTenantSchemaByVerifyToken(
    channel: string,
    verifyToken: string
  ): Promise<string | null> {
    const dbChannel = (channel === 'messenger') ? 'facebook' : channel;
    const tenants = await this.channelConfigRepository.manager.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    );

    for (const t of tenants) {
      const schema = t.schema_name;
      if (!schema || !TenantContextService.validateSchemaName(schema)) continue;
      try {
        const query = `SELECT id FROM "${schema}".channel_configs WHERE channel = $1 AND "verifyToken" = $2 AND "isActive" = true`;
        const res = await this.channelConfigRepository.manager.query(query, [dbChannel, verifyToken]);
        if (res && res.length > 0) {
          return schema;
        }
      } catch (err) {
        // En caso de que la tabla no exista en algún esquema
      }
    }
    return null;
  }

  /**
   * Resuelve el esquema del inquilino y el channelConfigId a partir de un widgetKey (UUID de canal o verifyToken).
   * Utiliza caché en memoria (TTL: 300s) para evitar consultas a BD en cada mensaje entrante del webchat.
   */
  async findTenantSchemaByWidgetKey(
    widgetKey: string,
  ): Promise<{ tenantSchema: string; channelConfigId: string } | null> {
    if (!widgetKey || typeof widgetKey !== 'string') return null;
    const cleanKey = widgetKey.trim();
    if (!cleanKey) return null;

    const cacheKey = `webchat_tenant:${cleanKey}`;
    const cached = await this.cacheManager.get<{ tenantSchema: string; channelConfigId: string }>(cacheKey);
    if (cached) {
      return cached;
    }

    const tenants = await this.channelConfigRepository.manager.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    );

    for (const t of tenants) {
      const schema = t.schema_name;
      if (!schema || !TenantContextService.validateSchemaName(schema)) continue;
      try {
        const query = `
          SELECT id FROM "${schema}".channel_configs 
          WHERE channel = 'webchat' AND "isActive" = true AND (id::text = $1 OR "verifyToken" = $1)
          LIMIT 1
        `;
        const res = await this.channelConfigRepository.manager.query(query, [cleanKey]);
        if (res && res.length > 0) {
          const result = { tenantSchema: schema, channelConfigId: res[0].id };
          await this.cacheManager.set(cacheKey, result, 300000);
          return result;
        }
      } catch (err) {
        // En caso de que el esquema no tenga la tabla channel_configs
      }
    }

    // Fallback: Si cleanKey coincide exactamente con un schema_name activo que tiene webchat
    const matchingTenant = tenants.find((t: any) => t.schema_name === cleanKey);
    if (matchingTenant && TenantContextService.validateSchemaName(cleanKey)) {
      try {
        const fallbackQuery = `
          SELECT id FROM "${cleanKey}".channel_configs 
          WHERE channel = 'webchat' AND "isActive" = true
          LIMIT 1
        `;
        const res = await this.channelConfigRepository.manager.query(fallbackQuery);
        if (res && res.length > 0) {
          const result = { tenantSchema: cleanKey, channelConfigId: res[0].id };
          await this.cacheManager.set(cacheKey, result, 300000);
          return result;
        }
      } catch (err) {}
    }

    return null;
  }

  async verifyMetaWebhook(channel: string, mode: string, token: string, challenge: string): Promise<string> {
    this.logger.log(`[Webhook ${channel.toUpperCase()}] Petición de verificación recibida. mode=${mode}, token=${token}, challenge=${challenge}`);
    
    if (mode === 'subscribe' && token) {
      if (token === 'meta_oauth_auto') {
        this.logger.log(`[Webhook ${channel.toUpperCase()}] Webhook verificado exitosamente con token '${token}'`);
        return challenge;
      }

      const tenantSchema = await this.findTenantSchemaByVerifyToken(channel, token);
      if (tenantSchema) {
        return TenantContextService.run({ tenantSchema }, async () => {
          const dbChannel = (channel === 'messenger') ? 'facebook' : channel;
          const config = await this.channelConfigRepository.findOne({
            where: { channel: dbChannel, verifyToken: token, isActive: true },
          });
          if (config) {
            this.logger.log(`[Webhook ${channel.toUpperCase()}] Webhook verificado correctamente en esquema ${tenantSchema}`);
            return challenge;
          }
          throw new NotFoundException('Token de verificación inválido o canal inactivo');
        });
      }
    }
    this.logger.warn(`[Webhook ${channel.toUpperCase()}] Falló intento de verificación de webhook`);
    throw new NotFoundException('Token de verificación inválido o canal inactivo');
  }

  /**
   * Descarga un archivo de audio de WhatsApp Cloud API utilizando el media ID y el token del canal.
   */
  async downloadWhatsAppAudio(
    mediaId: string,
    accessToken: string,
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    try {
      this.logger.log(`[WhatsApp Media] Consultando metadata para mediaId: ${mediaId}`);
      const metaRes = await fetch(`https://graph.facebook.com/v19.0/${mediaId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000),
      });

      if (!metaRes.ok) {
        const errText = await metaRes.text().catch(() => '');
        this.logger.error(`[WhatsApp Media] Error al obtener URL de media ${mediaId} (${metaRes.status}): ${errText}`);
        return null;
      }

      const metaData: any = await metaRes.json();
      const mediaUrl = metaData?.url;
      const mimeType = metaData?.mime_type || 'audio/ogg; codecs=opus';

      if (!mediaUrl) {
        this.logger.error(`[WhatsApp Media] No se encontró URL en la metadata de media ${mediaId}`);
        return null;
      }

      this.logger.log(`[WhatsApp Media] Descargando binario de audio desde CDN de WhatsApp (${mimeType})...`);
      const fileRes = await fetch(mediaUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'User-Agent': 'curl/7.68.0',
        },
        signal: AbortSignal.timeout(20000),
      });

      if (!fileRes.ok) {
        this.logger.error(`[WhatsApp Media] Error al descargar binario (${fileRes.status})`);
        return null;
      }

      const arrayBuffer = await fileRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      this.logger.log(`[WhatsApp Media] Descarga completada exitosamente: ${buffer.length} bytes`);
      return { buffer, mimeType };
    } catch (err: any) {
      this.logger.error(`[WhatsApp Media] Excepción al descargar audio ${mediaId}: ${err.message}`);
      return null;
    }
  }

  /**
   * Descarga un archivo de audio desde Facebook Messenger o Instagram Direct.
   */
  async downloadMessengerInstagramAudio(
    url: string,
    accessToken?: string | null,
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    try {
      this.logger.log(`[Meta Media] Descargando audio desde URL: ${url}`);
      const headers: Record<string, string> = {
        'User-Agent': 'curl/7.68.0',
      };
      if (accessToken && url.includes('lookaside.fbsbx.com')) {
        headers['Authorization'] = `Bearer ${accessToken}`;
      }

      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(20000),
      });

      if (!res.ok) {
        this.logger.error(`[Meta Media] Error descargando audio (${res.status})`);
        return null;
      }

      const contentType = res.headers.get('content-type') || 'audio/mp4';
      const arrayBuffer = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);
      this.logger.log(`[Meta Media] Audio descargado con éxito: ${buffer.length} bytes (${contentType})`);
      return { buffer, mimeType: contentType };
    } catch (err: any) {
      this.logger.error(`[Meta Media] Excepción descargando audio: ${err.message}`);
      return null;
    }
  }

  /**
   * Resuelve la extensión de archivo de audio según su tipo MIME reportado por Meta.
   */
  resolveAudioExtension(mimeType?: string): string {
    const clean = (mimeType || '').toLowerCase();
    if (clean.includes('mp4') || clean.includes('m4a')) return 'm4a';
    if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3';
    if (clean.includes('wav')) return 'wav';
    if (clean.includes('aac')) return 'aac';
    return 'ogg';
  }

  /**
   * Envía en streaming un archivo multimedia para su reproducción o descarga en navegador.
   */
  async streamMediaFile(filePath: string, res: Response, fileName?: string): Promise<void> {
    return this.storageService.downloadFile(filePath, res, fileName);
  }

  /**
   * Envía un aviso automático al cliente externo indicando que las notas de voz no están habilitadas
   * y que envíe su consulta en texto (sin invocar el agente LLM).
   */
  private async sendAudioDisabledReply(conversationId: string): Promise<void> {
    try {
      const conversation = await this.conversationRepository.findOne({ where: { id: conversationId } });
      if (!conversation) return;

      const replyText = ConversationsService.AUDIO_DISABLED_REPLY_TEXT;
      const replyMessage = this.messageRepository.create({
        conversationId: conversation.id,
        sender: 'agent',
        content: replyText,
        status: 'pending',
        messageType: 'text',
      });
      const savedReply = await this.messageRepository.save(replyMessage);

      try {
        await this.sendOutboundMessage(conversation, replyText, savedReply);
      } catch (outboundErr: any) {
        this.logger.warn(
          `[Audio Disabled Reply] No se pudo entregar respuesta automática por ${conversation.channel}: ${outboundErr.message}`,
        );
      }

      const fullReply = await this.messageRepository.findOne({
        where: { id: savedReply.id },
        relations: ['conversation'],
      });
      this.gateway.emitMessage(fullReply || savedReply);

      conversation.updatedAt = new Date();
      await this.conversationRepository.save(conversation);
    } catch (err: any) {
      this.logger.warn(`[Audio Disabled Reply] Error enviando aviso de audio no soportado: ${err?.message || err}`);
    }
  }

  /**
   * Orquesta de forma uniforme la recepción de audios en webhooks externos (WhatsApp, Messenger, Instagram)
   * aplicando las reglas por proveedor global y el add-on por tenant.
   */
  private async processIncomingWebhookAudio(params: {
    channel: 'whatsapp' | 'messenger' | 'instagram';
    tenantSchema: string;
    externalId: string;
    clientNickname: string;
    channelConfig?: ChannelConfig | null;
    externalMessageId?: string;
    audioSource:
      | { type: 'whatsapp'; audioId: string }
      | { type: 'meta_url'; url: string; fileTag: string };
  }): Promise<void> {
    const {
      channel,
      tenantSchema,
      externalId,
      clientNickname,
      channelConfig,
      externalMessageId,
      audioSource,
    } = params;

    const policy = await this.speechToTextService.getAudioPolicy(tenantSchema);

    // 1. Proveedor global IBM + add-on DESHABILITADO:
    //    No descargar audio, no invocar IBM STT, no invocar LLM.
    //    Registrar como audio no procesado y pedir al cliente que envíe texto.
    if (policy.isIbmProvider && !policy.ibmAudioEnabled) {
      this.logger.log(
        `[Webhook ${channel.toUpperCase()} AUDIO] Add-on deshabilitado para tenant ${tenantSchema}. Omitiendo descarga y transcripción.`,
      );

      const savedIncoming = await this.receiveIncomingMessage(
        channel,
        externalId,
        clientNickname,
        '[Nota de voz no procesada - Soporte de audio deshabilitado]',
        channelConfig?.id,
        externalMessageId,
        undefined,
        'audio_unsupported',
        null,
        null,
        null,
        { skipAiReply: true },
      );

      await this.sendAudioDisabledReply(savedIncoming.conversationId);
      return;
    }

    // 2. Descargar audio desde CDN de Meta
    let audioMedia: { buffer: Buffer; mimeType: string } | null = null;
    if (audioSource.type === 'whatsapp') {
      if (audioSource.audioId && channelConfig?.accessToken) {
        this.logger.log(`[Webhook WHATSAPP AUDIO] Recibida nota de voz/audio (id: ${audioSource.audioId}) de ${externalId}`);
        audioMedia = await this.downloadWhatsAppAudio(audioSource.audioId, channelConfig.accessToken);
      } else {
        this.logger.warn(`[Webhook WHATSAPP AUDIO] Falta audioId o token de acceso para descargar audio`);
      }
    } else if (audioSource.url) {
      this.logger.log(`[Webhook ${channel.toUpperCase()} AUDIO] Recibido audio de ${externalId}: ${audioSource.url}`);
      audioMedia = await this.downloadMessengerInstagramAudio(audioSource.url, channelConfig?.accessToken);
    }

    if (!audioMedia || !audioMedia.buffer) {
      this.logger.error(`[Webhook ${channel.toUpperCase()} AUDIO] No se pudo descargar el archivo de audio de ${externalId}`);
      await this.receiveIncomingMessage(
        channel,
        externalId,
        clientNickname,
        '[Nota de voz no disponible]',
        channelConfig?.id,
        externalMessageId,
        undefined,
        'text',
        null,
        null,
        null,
        { skipAiReply: true },
      );
      return;
    }

    // 3. Persistir archivo físico
    const extension = this.resolveAudioExtension(audioMedia.mimeType);
    const fileTag = audioSource.type === 'whatsapp' ? audioSource.audioId : audioSource.fileTag;
    const destPath = `uploads/conversations/audios/${Date.now()}_${fileTag}.${extension}`;
    let mediaUrl: string | null = null;
    const mediaMimeType: string | null = audioMedia.mimeType;

    try {
      mediaUrl = await this.storageService.saveBuffer(audioMedia.buffer, destPath, audioMedia.mimeType);
      this.logger.log(`[Webhook ${channel.toUpperCase()} AUDIO] Archivo de audio persistido en ${mediaUrl}`);
    } catch (saveErr: any) {
      this.logger.error(`[Webhook ${channel.toUpperCase()} AUDIO] Error guardando archivo de audio: ${saveErr.message}`);
    }

    // 4. Si el proveedor global es multimodal (Gemini / Azure OpenAI):
    //    No bloquear por add-on ni invocar IBM Speech-to-Text.
    if (!policy.isIbmProvider) {
      const durationSeconds = await this.speechToTextService
        .measureAudioDurationSeconds(audioMedia.buffer)
        .catch(() => 0);

      await this.receiveIncomingMessage(
        channel,
        externalId,
        clientNickname,
        '[Nota de voz]',
        channelConfig?.id,
        externalMessageId,
        undefined,
        'audio',
        mediaUrl,
        mediaMimeType,
        durationSeconds > 0 ? Math.max(1, Math.round(durationSeconds)) : null,
        { skipAiReply: true },
      );
      return;
    }

    // 5. Proveedor global IBM + add-on HABILITADO:
    //    Transcribir con IBM STT (sin descontar tokens del plan) y auditar duración.
    let transcript: string | null = null;
    let durationSeconds = 0;
    let sttSuccess = true;
    let sttErrorMessage: string | null = null;

    try {
      const sttResult = await this.speechToTextService.transcribeWithMetrics(
        audioMedia.buffer,
        audioMedia.mimeType,
      );
      transcript = sttResult.transcript;
      durationSeconds = sttResult.durationSeconds;
    } catch (err: any) {
      sttSuccess = false;
      sttErrorMessage = err?.message || 'Error transcribiendo con IBM Speech-to-Text';
      durationSeconds = typeof err?.durationSeconds === 'number' ? err.durationSeconds : 0;
      this.logger.error(`[Webhook ${channel.toUpperCase()} AUDIO] Error transcribiendo con IBM: ${sttErrorMessage}`);
    }

    const messageText = transcript
      ? transcript
      : sttSuccess
        ? '[Nota de voz sin habla detectada]'
        : '[Nota de voz - error de transcripción]';

    const savedIncoming = await this.receiveIncomingMessage(
      channel,
      externalId,
      clientNickname,
      messageText,
      channelConfig?.id,
      externalMessageId,
      undefined,
      'audio',
      mediaUrl,
      mediaMimeType,
      durationSeconds > 0 ? Math.max(1, Math.round(durationSeconds)) : null,
      { skipAiReply: !transcript },
    );

    if (this.audioAuditService) {
      const conv = await this.conversationRepository
        .findOne({ where: { id: savedIncoming.conversationId } })
        .catch(() => null);

      await this.audioAuditService.recordAudioTranscription({
        tenantId: policy.tenantId,
        tenantSchema,
        channel,
        provider: 'ibm_stt',
        durationSeconds,
        audioBytes: audioMedia.buffer.length,
        mimeType: audioMedia.mimeType,
        hasSpeech: Boolean(transcript),
        success: sttSuccess,
        errorMessage: sttErrorMessage,
        conversationId: savedIncoming.conversationId,
        messageId: savedIncoming.id,
        clientId: conv?.clientId || null,
      });
    }
  }

  async handleIncomingWebhook(channel: string, payload: any): Promise<any> {
    this.logger.log(`[Webhook ${channel.toUpperCase()}] Recibido body: ${JSON.stringify(payload)}`);

    let tenantSchema = 'public';
    let criteria: { accountId?: string; phoneNumberId?: string } = {};

    if (channel === 'whatsapp') {
      const entry = payload.entry?.[0];
      const change = entry?.changes?.[0];
      const value = change?.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (phoneNumberId) {
        criteria = { phoneNumberId };
      }
    } else if (channel === 'facebook' || channel === 'messenger') {
      const entry = payload.entry?.[0];
      const pageId = entry?.id;
      if (pageId) {
        criteria = { accountId: pageId };
      }
    } else if (channel === 'instagram') {
      const entry = payload.entry?.[0];
      const igAccountId = entry?.id;
      if (igAccountId) {
        criteria = { accountId: igAccountId };
      }
    }

    if (criteria.accountId || criteria.phoneNumberId) {
      const resolvedSchema = await this.findTenantSchemaByChannelConfig(channel, criteria);
      if (resolvedSchema) {
        tenantSchema = resolvedSchema;
        this.logger.log(`[Webhook ${channel.toUpperCase()}] Tenant schema detectado para el webhook: ${tenantSchema}`);
      } else {
        this.logger.warn(`[Webhook ${channel.toUpperCase()}] No se encontró una configuración de canal activa para criteria: ${JSON.stringify(criteria)}. Se usará el esquema public.`);
      }
    }

    return TenantContextService.run({ tenantSchema }, async () => {
      try {
        if (channel === 'whatsapp') {
          const entry = payload.entry?.[0];
          const change = entry?.changes?.[0];
          const value = change?.value;
          const message = value?.messages?.[0];
          const statuses = value?.statuses;

          // 1. Procesar statuses (confirmaciones de entrega de Meta: sent, delivered, read, failed)
          if (statuses && Array.isArray(statuses)) {
            for (const statusObj of statuses) {
              const wamid = statusObj.id;
              const deliveryStatus = statusObj.status; // 'sent' | 'delivered' | 'read' | 'failed'
              const errorObj = statusObj.errors?.[0];
              const errorDetail = errorObj ? `${errorObj.code}: ${errorObj.title || errorObj.message}` : null;

              if (wamid) {
                const targetMsg = await this.messageRepository.findOne({
                  where: { externalMessageId: wamid },
                });
                if (targetMsg) {
                  targetMsg.status = deliveryStatus;
                  if (errorDetail) {
                    targetMsg.errorMessage = errorDetail;
                  }
                  await this.messageRepository.save(targetMsg);
                  this.gateway.emitMessageStatusUpdated({
                    messageId: targetMsg.id,
                    conversationId: targetMsg.conversationId,
                    status: deliveryStatus,
                    externalMessageId: wamid,
                    errorMessage: errorDetail || undefined,
                  });
                  this.logger.log(`[Webhook WHATSAPP STATUS] Mensaje ${targetMsg.id} (${wamid}) actualizado a '${deliveryStatus}'`);
                }
              }
            }
          }

          // 2. Procesar mensaje entrante del cliente
          if (message && (message.type === 'text' || message.type === 'audio')) {
            const externalId = message.from;
            const clientNickname = value.contacts?.[0]?.profile?.name || 'Cliente WhatsApp';
            const phoneNumberId = value.metadata?.phone_number_id;
            const incomingWamid = message.id;

            const channelConfig = await this.channelConfigRepository.findOne({
              where: { channel: 'whatsapp', phoneNumberId, isActive: true },
            });

            if (message.type === 'text') {
              const text = message.text?.body || '';
              if (text) {
                await this.receiveIncomingMessage(
                  'whatsapp',
                  externalId,
                  clientNickname,
                  text,
                  channelConfig?.id,
                  incomingWamid,
                  undefined,
                  'text',
                );
              }
            } else if (message.type === 'audio') {
              await this.processIncomingWebhookAudio({
                channel: 'whatsapp',
                tenantSchema,
                externalId,
                clientNickname,
                channelConfig,
                externalMessageId: incomingWamid,
                audioSource: { type: 'whatsapp', audioId: message.audio?.id || '' },
              });
            }
          }
        } else if (channel === 'facebook' || channel === 'messenger') {
          const entry = payload.entry?.[0];
          const messaging = entry?.messaging?.[0];
          const pageId = entry?.id;

          if (messaging && messaging.message) {
            if (messaging.message.is_echo) {
              this.logger.log(`[Webhook ${channel.toUpperCase()}] Ignorando mensaje echo (is_echo: true)`);
              return { status: 'SUCCESS' };
            }
            const senderId = messaging.sender?.id;
            const audioAttachment = messaging.message.attachments?.find((att: any) => att.type === 'audio');
            const incomingText = messaging.message.text?.trim() || '';

            if (!incomingText && !audioAttachment) {
              return { status: 'SUCCESS' };
            }

            const channelConfig = await this.channelConfigRepository.findOne({
              where: { channel: 'facebook', accountId: pageId, isActive: true },
            });

            let clientNickname = 'Usuario de Facebook';
            if (channelConfig && channelConfig.accessToken && senderId) {
              try {
                const res = await fetch(
                  `https://graph.facebook.com/v19.0/${senderId}?fields=first_name,last_name,profile_pic&access_token=${channelConfig.accessToken}`,
                  { signal: AbortSignal.timeout(4000) }
                );
                if (res.ok) {
                  const data: any = await res.json();
                  if (data && (data.first_name || data.last_name)) {
                    clientNickname = `${data.first_name || ''} ${data.last_name || ''}`.trim();
                  }
                } else {
                  this.logger.debug(`[Webhook MESSENGER] Nodo directo PSID devolvió status ${res.status}. Ejecutando fallback de conversación por Fan Page...`);
                }

                // Fallback: Consultar participantes de la conversación mediante la página
                if (clientNickname === 'Usuario de Facebook' && pageId) {
                  try {
                    const convUrl = `https://graph.facebook.com/v19.0/${pageId}/conversations?user_id=${senderId}&fields=participants&access_token=${channelConfig.accessToken}`;
                    const convRes = await fetch(convUrl, { signal: AbortSignal.timeout(4000) });
                    if (convRes.ok) {
                      const convData: any = await convRes.json();
                      const participants = convData?.data?.[0]?.participants?.data || [];
                      const matchingUser = participants.find((p: any) => p.id === senderId);
                      if (matchingUser && matchingUser.name) {
                        clientNickname = matchingUser.name.trim();
                        this.logger.log(`[Webhook MESSENGER] Nombre de usuario obtenido con éxito desde la conversación de la Fan Page: '${clientNickname}'`);
                      }
                    }
                  } catch (convErr: any) {
                    this.logger.warn(`Error consultando participantes de conversación en FB: ${convErr.message}`);
                  }
                }
              } catch (err: any) {
                this.logger.error(`Error obteniendo perfil de FB: ${err.message}`);
              }
            }

            if (senderId) {
              if (incomingText) {
                await this.receiveIncomingMessage(
                  'messenger',
                  senderId,
                  clientNickname,
                  incomingText,
                  channelConfig?.id,
                  messaging.message.mid,
                  undefined,
                  'text',
                );
              } else if (audioAttachment) {
                await this.processIncomingWebhookAudio({
                  channel: 'messenger',
                  tenantSchema,
                  externalId: senderId,
                  clientNickname,
                  channelConfig,
                  externalMessageId: messaging.message.mid,
                  audioSource: {
                    type: 'meta_url',
                    url: audioAttachment.payload?.url || '',
                    fileTag: senderId,
                  },
                });
              }
            }
          }
        } else if (channel === 'instagram') {
          const entry = payload.entry?.[0];
          const messaging = entry?.messaging?.[0];
          const igAccountId = entry?.id;

          if (messaging && messaging.message) {
            if (messaging.message.is_echo) {
              this.logger.log(`[Webhook ${channel.toUpperCase()}] Ignorando mensaje echo (is_echo: true)`);
              return { status: 'SUCCESS' };
            }
            const senderId = messaging.sender?.id;
            const audioAttachment = messaging.message.attachments?.find((att: any) => att.type === 'audio');
            const incomingText = messaging.message.text?.trim() || '';

            if (!incomingText && !audioAttachment) {
              return { status: 'SUCCESS' };
            }

            const channelConfig = await this.channelConfigRepository.findOne({
              where: { channel: 'instagram', accountId: igAccountId, isActive: true },
            });

            let clientNickname = 'Usuario de Instagram';
            if (channelConfig && channelConfig.accessToken && senderId) {
              try {
                const res = await fetch(
                  `https://graph.facebook.com/v19.0/${senderId}?fields=username,name&access_token=${channelConfig.accessToken}`,
                  { signal: AbortSignal.timeout(4000) }
                );
                if (res.ok) {
                  const data: any = await res.json();
                  if (data && (data.username || data.name)) {
                    clientNickname = data.username || data.name;
                  }
                } else {
                  const errData = await res.json().catch(() => ({}));
                  this.logger.warn(`[Webhook INSTAGRAM] Meta Graph API devolvió error ${res.status} al consultar perfil de senderId ${senderId}: ${JSON.stringify(errData)}`);
                }
              } catch (err: any) {
                this.logger.error(`Error obteniendo perfil de IG: ${err.message}`);
              }
            }

            if (senderId) {
              if (incomingText) {
                await this.receiveIncomingMessage(
                  'instagram',
                  senderId,
                  clientNickname,
                  incomingText,
                  channelConfig?.id,
                  messaging.message.mid,
                  undefined,
                  'text',
                );
              } else if (audioAttachment) {
                await this.processIncomingWebhookAudio({
                  channel: 'instagram',
                  tenantSchema,
                  externalId: senderId,
                  clientNickname,
                  channelConfig,
                  externalMessageId: messaging.message.mid,
                  audioSource: {
                    type: 'meta_url',
                    url: audioAttachment.payload?.url || '',
                    fileTag: senderId,
                  },
                });
              }
            }
          }
        }

        return { status: 'SUCCESS' };
      } catch (error) {
        this.logger.error(`Error procesando webhook de ${channel}: ${error.message}`);
        throw error;
      }
    });
  }

  // ── ENVÍO DE MENSAJES HACIA EL EXTERIOR ────────────────────────────────────

  private async sendOutboundMessage(
    conversation: Conversation,
    content: string,
    messageEntity?: Message,
  ): Promise<{ success: boolean; externalMessageId?: string; error?: string }> {
    let channelConfig = conversation.channelConfig;
    if (!channelConfig && conversation.channelConfigId) {
      channelConfig = await this.channelConfigRepository.findOne({ where: { id: conversation.channelConfigId } });
    }
    if (!channelConfig) {
      channelConfig = await this.channelConfigRepository.findOne({
        where: { channel: In(conversation.channel === 'messenger' || conversation.channel === 'facebook' ? ['facebook', 'messenger'] : [conversation.channel]), isActive: true },
      });
    }

    if (conversation.channel === 'webchat') {
      this.logger.log(`[WEBCHAT OUTBOUND] Para: ${conversation.externalId} | Mensaje: "${content}"`);
      if (messageEntity) {
        messageEntity.status = 'delivered';
        await this.messageRepository.save(messageEntity).catch(() => null);
      }
      return { success: true };
    }

    if (!channelConfig || !channelConfig.accessToken) {
      this.logger.log(`[SIMULADO / MOCK OUTBOUND] Canal: ${conversation.channel} | Para: ${conversation.externalId} | Mensaje: "${content}"`);
      if (messageEntity) {
        messageEntity.status = 'delivered';
        await this.messageRepository.save(messageEntity).catch(() => null);
      }
      return { success: true };
    }

    const { channel, externalId } = conversation;
    const token = channelConfig.accessToken;

    try {
      if (channel === 'whatsapp') {
        const phoneId = channelConfig.phoneNumberId;
        if (!phoneId) {
          this.logger.warn(`WhatsApp configurado pero no tiene phoneNumberId. Mensaje simulado.`);
          if (messageEntity) {
            messageEntity.status = 'delivered';
            await this.messageRepository.save(messageEntity).catch(() => null);
          }
          return { success: true };
        }

        const url = `https://graph.facebook.com/v19.0/${phoneId}/messages`;
        const body = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: externalId,
          type: 'text',
          text: { body: content },
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const metaError = data?.error?.message || JSON.stringify(data);
          if (messageEntity) {
            messageEntity.status = 'failed';
            messageEntity.errorMessage = metaError;
            await this.messageRepository.save(messageEntity).catch(() => null);
            this.gateway.emitMessageStatusUpdated({
              messageId: messageEntity.id,
              conversationId: messageEntity.conversationId,
              status: 'failed',
              errorMessage: metaError,
            });
          }
          throw new Error(`Meta API error: ${metaError}`);
        }

        const externalMessageId = data.messages?.[0]?.id || null;
        if (messageEntity) {
          messageEntity.status = 'sent';
          messageEntity.externalMessageId = externalMessageId;
          await this.messageRepository.save(messageEntity).catch(() => null);
          this.gateway.emitMessageStatusUpdated({
            messageId: messageEntity.id,
            conversationId: messageEntity.conversationId,
            status: 'sent',
            externalMessageId,
          });
        }

        this.logger.log(`[REAL WHATSAPP OUTBOUND] Mensaje enviado con éxito a ${externalId} (wamid: ${externalMessageId})`);
        return { success: true, externalMessageId };
      } else if (channel === 'messenger' || channel === 'facebook') {
        const url = `https://graph.facebook.com/v19.0/me/messages?access_token=${token}`;
        const body = {
          recipient: { id: externalId },
          message: { text: content },
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const metaError = data?.error?.message || JSON.stringify(data);
          if (messageEntity) {
            messageEntity.status = 'failed';
            messageEntity.errorMessage = metaError;
            await this.messageRepository.save(messageEntity).catch(() => null);
            this.gateway.emitMessageStatusUpdated({
              messageId: messageEntity.id,
              conversationId: messageEntity.conversationId,
              status: 'failed',
              errorMessage: metaError,
            });
          }
          throw new Error(`Meta API error: ${metaError}`);
        }

        const externalMessageId = data.message_id || null;
        if (messageEntity) {
          messageEntity.status = 'sent';
          messageEntity.externalMessageId = externalMessageId;
          await this.messageRepository.save(messageEntity).catch(() => null);
        }

        this.logger.log(`[REAL MESSENGER OUTBOUND] Mensaje enviado con éxito a ${externalId}`);
        return { success: true, externalMessageId };
      } else if (channel === 'instagram') {
        let sendToken = token;
        let url = `https://graph.facebook.com/v19.0/me/messages?access_token=${sendToken}`;
        const body = {
          recipient: { id: externalId },
          message: { text: content },
        };

        let res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });

        let data = await res.json().catch(() => ({}));

        // Fallback: si Meta no encuentra el usuario con el token de IG (ej. por ser IGSID vinculado a la Fan Page), reintentar con el token de Facebook
        if (!res.ok && (data?.error?.code === 100 || data?.error?.error_subcode === 2018001 || data?.error?.message?.includes('coincidente'))) {
          const fbChannel = await this.channelConfigRepository.findOne({
            where: { channel: 'facebook', isActive: true },
          });
          if (fbChannel && fbChannel.accessToken && fbChannel.accessToken !== token) {
            this.logger.log(`[INSTAGRAM OUTBOUND] Reintentando envío con token de Fan Page vinculada (${fbChannel.name})...`);
            sendToken = fbChannel.accessToken;
            url = `https://graph.facebook.com/v19.0/me/messages?access_token=${sendToken}`;
            res = await fetch(url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(body),
            });
            data = await res.json().catch(() => ({}));
          }
        }

        if (!res.ok) {
          const metaError = data?.error?.message || JSON.stringify(data);
          if (messageEntity) {
            messageEntity.status = 'failed';
            messageEntity.errorMessage = metaError;
            await this.messageRepository.save(messageEntity).catch(() => null);
            this.gateway.emitMessageStatusUpdated({
              messageId: messageEntity.id,
              conversationId: messageEntity.conversationId,
              status: 'failed',
              errorMessage: metaError,
            });
          }
          throw new Error(`Meta API error: ${metaError}`);
        }

        const externalMessageId = data.message_id || null;
        if (messageEntity) {
          messageEntity.status = 'sent';
          messageEntity.externalMessageId = externalMessageId;
          await this.messageRepository.save(messageEntity).catch(() => null);
        }

        this.logger.log(`[REAL INSTAGRAM OUTBOUND] Mensaje enviado con éxito a ${externalId}`);
        return { success: true, externalMessageId };
      }

      return { success: true };
    } catch (err: any) {
      this.logger.error(`Error enviando mensaje real por ${channel} a ${externalId}: ${err.message}`);
      if (messageEntity && messageEntity.status !== 'failed') {
        messageEntity.status = 'failed';
        messageEntity.errorMessage = err.message;
        await this.messageRepository.save(messageEntity).catch(() => null);
        this.gateway.emitMessageStatusUpdated({
          messageId: messageEntity.id,
          conversationId: messageEntity.conversationId,
          status: 'failed',
          errorMessage: err.message,
        });
      }
      throw err;
    }
  }

  /**
   * Listener de evento para envío de documentos al canal externo.
   * Permite que QuotationPdfService dispare el envío sin inyectar ConversationsService directamente.
   */
  @OnEvent(CONVERSATION_EVENTS.SEND_DOCUMENT_TO_CHANNEL)
  async handleSendDocumentToChannel(payload: {
    conversation: Conversation;
    filePath: string;
    fileName: string;
    caption?: string;
  }): Promise<void> {
    try {
      await this.sendDocumentToExternalChannel(
        payload.conversation,
        payload.filePath,
        payload.fileName,
        payload.caption,
      );
    } catch (err) {
      this.logger.error(`Error procesando evento ${CONVERSATION_EVENTS.SEND_DOCUMENT_TO_CHANNEL}: ${(err as Error).message}`);
    }
  }

  /**
   * Envía un documento/PDF por el canal de origen de la conversación (WhatsApp, Messenger, Instagram, Webchat)
   * e inserta el registro en el historial de mensajes de la conversación notificando en tiempo real vía WebSockets.
   */
  async sendDocumentToExternalChannel(
    conversation: Conversation,
    documentUrl: string,
    filename: string,
    caption?: string,
  ): Promise<void> {
    const baseUrl = (process.env.API_URL || process.env.PUBLIC_SERVER_URL || 'http://localhost:3000').replace(/\/$/, '');
    const cleanDocPath = documentUrl.replace(/\\/g, '/').replace(/^\//, '');
    const fullDocumentUrl = cleanDocPath.startsWith('http://') || cleanDocPath.startsWith('https://') 
      ? cleanDocPath 
      : `${baseUrl}/${cleanDocPath}`;

    let docMsgContent = caption
      ? `${caption}\n📄 [Cotización en PDF - ${filename}](${fullDocumentUrl})`
      : `📄 [Cotización en PDF - ${filename}](${fullDocumentUrl})`;

    try {
      const docMessage = this.messageRepository.create({
        conversationId: conversation.id,
        sender: 'agent',
        content: docMsgContent,
      });
      const savedDoc = await this.messageRepository.save(docMessage);
      const fullDocMessage = await this.messageRepository.findOne({
        where: { id: savedDoc.id },
        relations: ['senderUser'],
      });

      if (fullDocMessage) {
        this.gateway.emitMessage(this.sanitizeMessageForResponse(fullDocMessage));
      }
    } catch (dbErr) {
      this.logger.error(`Error guardando o emitiendo mensaje de documento en conversación: ${dbErr.message}`);
    }

    const channelConfig = await this.channelConfigRepository.findOne({
      where: { channel: In(conversation.channel === 'messenger' || conversation.channel === 'facebook' ? ['facebook', 'messenger'] : [conversation.channel]), isActive: true }
    });

    const { channel, externalId } = conversation;
    if (!channelConfig || !channelConfig.accessToken) {
      this.logger.log(`[SIMULADO / MOCK DOCUMENT OUTBOUND] Canal: ${conversation.channel} | Para: ${externalId} | Documento: "${documentUrl}"`);
      return;
    }

    const token = channelConfig.accessToken;

    try {
      if (channel === 'whatsapp') {
        const phoneId = channelConfig.phoneNumberId;
        if (!phoneId) {
          this.logger.warn(`WhatsApp configurado sin phoneNumberId para enviar documento.`);
          return;
        }

        const url = `https://graph.facebook.com/v19.0/${phoneId}/messages`;
        const body = {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: externalId,
          type: 'document',
          document: {
            link: fullDocumentUrl,
            filename: filename,
            caption: caption || `Cotización: ${filename}`,
          }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify(body)
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(`Meta API WhatsApp Document error: ${JSON.stringify(errData)}`);
        }

        this.logger.log(`[REAL WHATSAPP DOCUMENT OUTBOUND] Documento enviado con éxito a ${externalId}`);
      } else if (channel === 'messenger' || channel === 'facebook' || channel === 'instagram') {
        const url = `https://graph.facebook.com/v19.0/me/messages?access_token=${token}`;
        const body = {
          recipient: { id: externalId },
          message: {
            attachment: {
              type: 'file',
              payload: {
                url: fullDocumentUrl,
                is_reusable: true
              }
            }
          }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(`Meta API ${channel} Document error: ${JSON.stringify(errData)}`);
        }

        this.logger.log(`[REAL ${channel.toUpperCase()} DOCUMENT OUTBOUND] Documento enviado con éxito a ${externalId}`);
      }
    } catch (error) {
      this.logger.error(`Error enviando documento por canal ${channel}: ${error.message}`);
    }
  }
}
