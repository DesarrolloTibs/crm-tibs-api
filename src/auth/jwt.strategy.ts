import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UsersService } from '../users/users.service';


@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  async validate(payload: any) {
    if (payload.type && payload.type !== 'access') {
      throw new UnauthorizedException('Tipo de token inválido.');
    }
    const tenant = payload.tenant || 'public';
    const isActive = await this.usersService.isUserActiveCached(payload.sub, tenant);
    if (!isActive) {
      throw new UnauthorizedException('La cuenta de usuario se encuentra inactiva.');
    }
    return {
      id: payload.sub,
      userId: payload.sub,
      username: payload.username,
      role: payload.role,
      tenant,
    };
  }
}