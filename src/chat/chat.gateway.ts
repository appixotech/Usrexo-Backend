import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../prisma/prisma.service';
import { PushNotificationService } from '../notifications/push.service';
import { AuthPayload } from '../common/guards';

@WebSocketGateway({
  namespace: '/chat',
  cors: {
    origin: true,
    credentials: true,
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private jwt: JwtService,
    private config: ConfigService,
    private prisma: PrismaService,
    private push: PushNotificationService,
  ) {}

  private extractToken(client: Socket): string | null {
    const authToken = client.handshake.auth?.token;
    if (typeof authToken === 'string' && authToken.trim()) {
      return authToken.replace(/^Bearer\s+/i, '').trim();
    }
    const header = client.handshake.headers?.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      return header.slice(7).trim();
    }
    return null;
  }

  async handleConnection(client: Socket) {
    const token = this.extractToken(client);
    if (!token) {
      client.disconnect(true);
      return;
    }

    try {
      const payload = await this.jwt.verifyAsync<AuthPayload>(token, {
        secret: this.config.get<string>('JWT_APP_SECRET', 'dev-app-secret'),
      });
      if (payload.scope !== 'app') {
        client.disconnect(true);
        return;
      }
      client.data.userId = payload.sub;
      await client.join(`user:${payload.sub}`);
      this.logger.debug(`Socket connected: user=${payload.sub} sid=${client.id}`);
    } catch {
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    if (client.data?.userId) {
      this.logger.debug(`Socket disconnected: user=${client.data.userId} sid=${client.id}`);
    }
  }

  @SubscribeMessage('join_conversation')
  async onJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string },
  ) {
    const userId = client.data?.userId as string | undefined;
    const conversationId = payload?.conversationId;
    if (!userId || !conversationId) return { ok: false, error: 'Missing conversationId' };

    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { id: true, renterId: true, ownerId: true },
    });
    if (!conv || (conv.renterId !== userId && conv.ownerId !== userId)) {
      return { ok: false, error: 'Forbidden' };
    }

    await client.join(`conv:${conversationId}`);
    return { ok: true, conversationId };
  }

  @SubscribeMessage('leave_conversation')
  async onLeaveConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string },
  ) {
    if (payload?.conversationId) {
      await client.leave(`conv:${payload.conversationId}`);
    }
    return { ok: true };
  }

  @SubscribeMessage('typing')
  onTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string; isTyping?: boolean },
  ) {
    const userId = client.data?.userId as string | undefined;
    const conversationId = payload?.conversationId;
    if (!userId || !conversationId) return;
    const room = `conv:${conversationId}`;
    // Only allow typing broadcasts from verified members already joined to the room
    if (!client.rooms.has(room)) return;
    client.to(room).emit('typing', {
      conversationId,
      userId,
      isTyping: Boolean(payload.isTyping),
    });
  }

  @SubscribeMessage('send_message')
  async onSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { conversationId?: string; text?: string },
  ) {
    const userId = client.data?.userId as string | undefined;
    const conversationId = payload?.conversationId;
    const text = payload?.text?.trim();
    if (!userId || !conversationId || !text) {
      return { ok: false, error: 'Invalid message payload' };
    }
    if (text.length > 2000) {
      return { ok: false, error: 'Message is too long (max 2000 characters)' };
    }

    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { product: { select: { name: true } } },
    });
    if (!conv || (conv.renterId !== userId && conv.ownerId !== userId)) {
      return { ok: false, error: 'Forbidden' };
    }

    const msg = await this.prisma.message.create({
      data: { conversationId, senderId: userId, text },
    });
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: { lastMessageAt: new Date() },
    });

    this.emitNewMessage(conversationId, msg, [conv.renterId, conv.ownerId]);

    const recipientId = conv.renterId === userId ? conv.ownerId : conv.renterId;
    await this.push.sendToUser(
      recipientId,
      conv.product?.name || 'New message on Usrexo',
      text.length > 100 ? `${text.slice(0, 97)}...` : text,
      { type: 'CHAT', conversationId },
    );

    return { ok: true, message: msg };
  }

  emitNewMessage(conversationId: string, message: unknown, participantIds?: string[]) {
    if (!this.server) return;
    this.server.to(`conv:${conversationId}`).emit('new_message', message);
    if (participantIds?.length) {
      for (const uid of participantIds) {
        this.server.to(`user:${uid}`).emit('conversation_updated', { conversationId });
      }
    }
  }
}
