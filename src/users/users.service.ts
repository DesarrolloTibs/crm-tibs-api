import { Injectable, NotFoundException, BadRequestException, ForbiddenException, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { User } from './entities/user.entity';
import * as bcrypt from 'bcrypt';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto, UpdateUserStatusDto } from './dto/update-user.dto';
import { Role } from '../role.enum';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { StorageService } from '../storage/storage.service';

type UserWithTenantSchema = User & { tenantSchema?: string };

@Injectable()
export class UsersService implements OnModuleInit {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly dataSource: DataSource,
    @Optional()
    private readonly storageService?: StorageService,
  ) {}

  /**
   * Valida que un correo electrónico sea único en todo el sistema (en public.users y en todos los esquemas de tenants activos).
   */
  async checkEmailUnique(email: string, excludeUserId?: string): Promise<void> {
    if (!email) return;
    const cleanEmail = email.toLowerCase().trim();

    // 1. Verificar en public.users
    const suRows = await this.dataSource.query(
      `SELECT id FROM public.users WHERE LOWER(email) = LOWER($1) ${excludeUserId ? 'AND id::text != $2' : ''}`,
      excludeUserId ? [cleanEmail, excludeUserId] : [cleanEmail]
    ).catch(() => []);

    if (suRows && suRows.length > 0) {
      throw new BadRequestException(`El correo electrónico "${email}" ya está registrado en el sistema.`);
    }

    // 2. Verificar en todos los esquemas de tenants activos
    const tenants = await this.dataSource.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    ).catch(() => []);

    for (const t of tenants) {
      if (!TenantContextService.validateSchemaName(t.schema_name)) continue;
      try {
        const rows = await this.dataSource.query(
          `SELECT id FROM "${t.schema_name}".users WHERE LOWER(email) = LOWER($1) ${excludeUserId ? 'AND id::text != $2' : ''}`,
          excludeUserId ? [cleanEmail, excludeUserId] : [cleanEmail]
        );
        if (rows && rows.length > 0) {
          throw new BadRequestException(`El correo electrónico "${email}" ya está registrado en el sistema.`);
        }
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
      }
    }
  }

  async onModuleInit() {
    try {
      // 1. Asegurar extensión pgvector en esquema public de Supabase y otorgar accesos globales
      try {
        await this.dataSource.query(`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;`);
        await this.dataSource.query(`GRANT USAGE ON SCHEMA public TO PUBLIC;`);
      } catch (e) {}

      // 2. Asegurar que en public.users exista el usuario SuperAdmin por defecto
      const adminExists = await this.dataSource.query(
        `SELECT id FROM public.users WHERE LOWER(email) = LOWER($1) OR role = 'superadmin'`,
        ['jonathan.amador@tibs.com.mx']
      );
      if (!adminExists || adminExists.length === 0) {
        const hashedPassword = await bcrypt.hash('12345678', 10);
        await this.dataSource.query(
          `INSERT INTO public.users (username, email, password, role, "isActive")
           VALUES ('Jonathan Amador', 'jonathan.amador@tibs.com.mx', $1, 'superadmin', true)`,
          [hashedPassword]
        );
      }
    } catch (err) {
      // Ignorar si la BD no está lista en inicio
    }
  }

  private static checkedSchemas = new Set<string>();
  private static activeStatusCache = new Map<string, { active: boolean; expiresAt: number }>();
  private static readonly ACTIVE_CACHE_TTL_MS = 15_000;

  private invalidateUserActiveCache(userId: string, schema?: string): void {
    if (schema) {
      UsersService.activeStatusCache.delete(`${schema}:${userId}`);
      return;
    }
    for (const key of UsersService.activeStatusCache.keys()) {
      if (key.endsWith(`:${userId}`)) {
        UsersService.activeStatusCache.delete(key);
      }
    }
  }

  /**
   * Verifica si el usuario de un token JWT sigue activo en su esquema de origen.
   */
  async isUserActiveCached(userId: string, tenantSchema = 'public'): Promise<boolean> {
    if (!userId) return false;
    const schema = tenantSchema || 'public';
    if (schema !== 'public' && !TenantContextService.validateSchemaName(schema)) {
      return false;
    }

    const cacheKey = `${schema}:${userId}`;
    const now = Date.now();
    const cached = UsersService.activeStatusCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return cached.active;
    }

    if (schema !== 'public') {
      await this.ensureTenantUserColumns(schema);
    }

    const rows = await this.dataSource.query(
      `SELECT "isActive" FROM "${schema}".users WHERE id::text = $1 LIMIT 1`,
      [userId],
    );
    const active = Boolean(rows && rows.length > 0 && rows[0].isActive !== false);
    UsersService.activeStatusCache.set(cacheKey, {
      active,
      expiresAt: now + UsersService.ACTIVE_CACHE_TTL_MS,
    });
    return active;
  }

  private async ensureTenantUserColumns(tenantSchema: string) {
    if (!tenantSchema || tenantSchema === 'public' || !TenantContextService.validateSchemaName(tenantSchema) || UsersService.checkedSchemas.has(tenantSchema)) return;
    try {
      await this.dataSource.query(
        `ALTER TABLE "${tenantSchema}".users ADD COLUMN IF NOT EXISTS "isActive" boolean NOT NULL DEFAULT true;
         ALTER TABLE "${tenantSchema}".users ADD COLUMN IF NOT EXISTS "profileImageUrl" varchar(500) NULL;`
      );
      UsersService.checkedSchemas.add(tenantSchema);
    } catch (err) {
      // Ignorar si ya existe
    }
  }

  async findOneByEmail(email: string): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema !== 'public') {
      if (!TenantContextService.validateSchemaName(tenantSchema)) {
        throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
      }
      await this.ensureTenantUserColumns(tenantSchema);
      const rows = await this.dataSource.query(
        `SELECT id, username, email, password, role, "isActive" FROM "${tenantSchema}".users WHERE LOWER(email) = LOWER($1)`,
        [email]
      );
      if (rows.length > 0) return this.withTenantSchema(rows[0], tenantSchema);
    }

    const suRows = await this.dataSource.query(
      `SELECT id, username, email, password, role, "isActive" FROM public.users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    if (suRows.length > 0) return this.withTenantSchema(suRows[0], 'public');

    const tenants = await this.dataSource.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    ).catch(() => []);

    for (const t of tenants) {
      if (!TenantContextService.validateSchemaName(t.schema_name)) continue;
      try {
        const rows = await this.dataSource.query(
          `SELECT id, username, email, password, role, "isActive" FROM "${t.schema_name}".users WHERE LOWER(email) = LOWER($1)`,
          [email]
        );
        if (rows && rows.length > 0) return this.withTenantSchema(rows[0], t.schema_name);
      } catch (err) {}
    }

    throw new NotFoundException('Usuario no encontrado');
  }

  async findOneById(id: string): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema !== 'public') {
      if (!TenantContextService.validateSchemaName(tenantSchema)) {
        throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
      }
      await this.ensureTenantUserColumns(tenantSchema);
      const rows = await this.dataSource.query(
        `SELECT id, username, email, role, "isActive", "profileImageUrl" FROM "${tenantSchema}".users WHERE id::text = $1`,
        [id]
      );
      if (rows.length > 0) return rows[0] as User;
    }

    const suRows = await this.dataSource.query(
      `SELECT id, username, email, role, "isActive" FROM public.users WHERE id::text = $1`,
      [id]
    );
    if (suRows.length > 0) return suRows[0] as User;

    throw new NotFoundException('Usuario no encontrado');
  }

  /**
   * Verifica que un usuario exista en el esquema activo y esté habilitado (`isActive !== false`).
   */
  async assertActiveUser(userId: string): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema !== 'public') {
      if (!TenantContextService.validateSchemaName(tenantSchema)) {
        throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
      }
      await this.ensureTenantUserColumns(tenantSchema);
      const rows = await this.dataSource.query(
        `SELECT id, username, email, role, "isActive", "profileImageUrl"
         FROM "${tenantSchema}".users
         WHERE id::text = $1 AND LOWER(role::text) != 'superadmin'
         LIMIT 1`,
        [userId],
      );
      if (!rows || rows.length === 0) {
        throw new NotFoundException(`El usuario con ID "${userId}" no existe en la organización.`);
      }
      if (rows[0].isActive === false) {
        throw new BadRequestException(`El usuario "${rows[0].username}" se encuentra inactivo y no puede ser asignado.`);
      }
      return rows[0] as User;
    }

    const suRows = await this.dataSource.query(
      `SELECT id, username, email, role, "isActive" FROM public.users WHERE id::text = $1 LIMIT 1`,
      [userId],
    );
    if (!suRows || suRows.length === 0) {
      throw new NotFoundException(`El usuario con ID "${userId}" no existe.`);
    }
    if (suRows[0].isActive === false) {
      throw new BadRequestException(`El usuario "${suRows[0].username}" se encuentra inactivo y no puede ser asignado.`);
    }
    return suRows[0] as User;
  }

  async create(userData: CreateUserDto, currentUser?: User): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    const callerRole = (currentUser?.role || '').toString().toLowerCase().trim();
    const requestedRole = (userData.role || Role.Executive).toString().toLowerCase().trim();

    if (tenantSchema !== 'public' && requestedRole === Role.SuperAdmin) {
      throw new ForbiddenException('No está permitido crear usuarios SuperAdmin dentro de una organización.');
    }
    if (tenantSchema === 'public' && currentUser && callerRole !== Role.SuperAdmin) {
      throw new ForbiddenException('Solo SuperAdmin puede crear usuarios globales.');
    }

    await this.checkEmailUnique(userData.email);
    const hashedPassword = await bcrypt.hash(userData.password, 10);

    if (tenantSchema === 'public') {
      const rows = await this.dataSource.query(
        `INSERT INTO public.users (username, email, password, role, "isActive") VALUES ($1, $2, $3, 'superadmin', $4) RETURNING id, username, email, role, "isActive"`,
        [userData.username, userData.email, hashedPassword, userData.isActive ?? true]
      );
      return rows[0] as User;
    }

    if (!TenantContextService.validateSchemaName(tenantSchema)) {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }

    await this.ensureTenantUserColumns(tenantSchema);
    const roleToSet = requestedRole === Role.Admin ? Role.Admin : Role.Executive;
    const rows = await this.dataSource.query(
      `INSERT INTO "${tenantSchema}".users (username, email, password, role, "isActive", "profileImageUrl") VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, username, email, role, "isActive", "profileImageUrl"`,
      [
        userData.username,
        userData.email,
        hashedPassword,
        roleToSet,
        userData.isActive ?? true,
        userData.profileImageUrl ?? null,
      ]
    );
    return rows[0] as User;
  }

  async update(id: string, updateUserDto: UpdateUserDto, _currentUser?: User): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    await this.findOneById(id);

    if (updateUserDto.email) {
      await this.checkEmailUnique(updateUserDto.email, id);
    }

    let hashedPassword: string | undefined;
    if (updateUserDto.password) {
      hashedPassword = await bcrypt.hash(updateUserDto.password, 10);
    }

    const setClauses: string[] = [];
    const values: any[] = [];
    const pushCol = (colSql: string, val: any) => {
      values.push(val);
      setClauses.push(`${colSql} = $${values.length}`);
    };

    if (updateUserDto.username !== undefined) pushCol('username', updateUserDto.username);
    if (updateUserDto.email !== undefined) pushCol('email', updateUserDto.email);
    if (hashedPassword !== undefined) pushCol('password', hashedPassword);
    if (updateUserDto.isActive !== undefined) pushCol('"isActive"', updateUserDto.isActive);

    if (tenantSchema === 'public') {
      if (setClauses.length === 0) {
        return this.findOneById(id);
      }
      values.push(id);
      await this.dataSource.query(
        `UPDATE public.users SET ${setClauses.join(', ')} WHERE id::text = $${values.length} AND LOWER(role::text) = 'superadmin'`,
        values
      );
      this.invalidateUserActiveCache(id, 'public');
      return this.findOneById(id);
    }

    if (!TenantContextService.validateSchemaName(tenantSchema)) {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }

    await this.ensureTenantUserColumns(tenantSchema);

    if (updateUserDto.role !== undefined) {
      const requestedRole = updateUserDto.role.toString().toLowerCase().trim();
      if (requestedRole === Role.SuperAdmin) {
        throw new ForbiddenException('No se puede escalar a rol SuperAdmin dentro de una organización.');
      }
      pushCol('role', requestedRole === Role.Admin ? Role.Admin : Role.Executive);
    }
    if (updateUserDto.profileImageUrl !== undefined) {
      pushCol('"profileImageUrl"', updateUserDto.profileImageUrl);
    }

    if (setClauses.length > 0) {
      values.push(id);
      await this.dataSource.query(
        `UPDATE "${tenantSchema}".users SET ${setClauses.join(', ')} WHERE id::text = $${values.length}`,
        values
      );
    }
    this.invalidateUserActiveCache(id, tenantSchema);
    return this.findOneById(id);
  }

  async updateStatus(id: string, updateUserStatusDto: UpdateUserStatusDto): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema === 'public') {
      await this.dataSource.query(
        `UPDATE public.users SET "isActive" = $1 WHERE id::text = $2 AND LOWER(role::text) = 'superadmin'`,
        [updateUserStatusDto.isActive, id]
      );
      this.invalidateUserActiveCache(id, 'public');
      return this.findOneById(id);
    }
    if (!TenantContextService.validateSchemaName(tenantSchema)) {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }
    await this.ensureTenantUserColumns(tenantSchema);
    await this.dataSource.query(
      `UPDATE "${tenantSchema}".users SET "isActive" = $1 WHERE id::text = $2`,
      [updateUserStatusDto.isActive, id]
    );
    this.invalidateUserActiveCache(id, tenantSchema);
    return this.findOneById(id);
  }

  async findAll(): Promise<User[]> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema === 'public') {
      const rows = await this.dataSource.query(
        `SELECT id, username, email, role, "isActive" FROM public.users WHERE LOWER(role::text) = 'superadmin' ORDER BY id DESC`
      );
      return rows as User[];
    }
    if (!TenantContextService.validateSchemaName(tenantSchema)) {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }
    await this.ensureTenantUserColumns(tenantSchema);
    const rows = await this.dataSource.query(
      `SELECT id, username, email, role, "isActive", "profileImageUrl" FROM "${tenantSchema}".users WHERE LOWER(role::text) != 'superadmin' ORDER BY id DESC`
    );
    return rows as User[];
  }

  async findAllActive(): Promise<User[]> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema === 'public') {
      const rows = await this.dataSource.query(
        `SELECT id, username, email, role, "isActive" FROM public.users WHERE "isActive" = true AND LOWER(role::text) = 'superadmin' ORDER BY id DESC`
      );
      return rows as User[];
    }
    if (!TenantContextService.validateSchemaName(tenantSchema)) {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }
    await this.ensureTenantUserColumns(tenantSchema);
    const rows = await this.dataSource.query(
      `SELECT id, username, email, role, "isActive", "profileImageUrl" FROM "${tenantSchema}".users WHERE "isActive" = true AND LOWER(role::text) != 'superadmin' ORDER BY id DESC`
    );
    return rows as User[];
  }

  async remove(id: string): Promise<void> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema === 'public') {
      await this.dataSource.query(
        `DELETE FROM public.users WHERE id::text = $1 AND role = 'superadmin'`,
        [id]
      );
      this.invalidateUserActiveCache(id, 'public');
    } else if (TenantContextService.validateSchemaName(tenantSchema)) {
      await this.dataSource.query(
        `DELETE FROM "${tenantSchema}".users WHERE id::text = $1`,
        [id]
      );
      this.invalidateUserActiveCache(id, tenantSchema);
    } else {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }
  }

  async uploadProfileImageFile(userId: string, file: Express.Multer.File): Promise<User> {
    if (!file) {
      throw new BadRequestException('Se requiere un archivo de imagen.');
    }
    const existing = await this.findOneById(userId).catch(() => null);
    const relativePath = file.path.replace(/\\/g, '/');
    const imageUrl = this.storageService
      ? await this.storageService.uploadFile(file.path, `/${relativePath}`)
      : `/${relativePath}`;

    if (existing?.profileImageUrl && existing.profileImageUrl !== imageUrl && this.storageService) {
      await this.storageService.deleteFile(existing.profileImageUrl);
    }
    return this.updateProfileImage(userId, imageUrl);
  }

  async updateProfileImage(userId: string, imageUrl: string): Promise<User> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    if (tenantSchema !== 'public') {
      if (!TenantContextService.validateSchemaName(tenantSchema)) {
        throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
      }
      await this.dataSource.query(
        `UPDATE "${tenantSchema}".users SET "profileImageUrl" = $1 WHERE id::text = $2`,
        [imageUrl, userId]
      );
    }
    return this.findOneById(userId);
  }

  async findOneByResetToken(token: string): Promise<User | null> {
    const tenantSchema = TenantContextService.getTenantSchema() || 'public';
    // Los aliases son necesarios porque esta consulta se ejecuta con dataSource.query(),
    // que devuelve los nombres de PostgreSQL tal cual y no aplica el mapeo de TypeORM.
    const userColumns = 'id, username, email, password, role, "isActive", reset_password_token AS "resetPasswordToken", reset_password_expires AS "resetPasswordExpires"';

    // El enlace de recuperación no contiene el tenant; primero usamos el contexto
    // actual y después buscamos en el resto de tenants activos.
    const schemasToSearch = new Set<string>([tenantSchema, 'public']);
    const tenants = await this.dataSource.query(
      `SELECT schema_name FROM public.tenants WHERE is_active = true`
    ).catch(() => []);
    for (const tenant of tenants) {
      if (TenantContextService.validateSchemaName(tenant.schema_name)) {
        schemasToSearch.add(tenant.schema_name);
      }
    }

    for (const schema of schemasToSearch) {
      if (schema !== 'public' && !TenantContextService.validateSchemaName(schema)) continue;
      const rows = await this.dataSource.query(
        `SELECT ${userColumns} FROM "${schema}".users WHERE reset_password_token = $1`,
        [token]
      );
      if (rows.length > 0) return this.withTenantSchema(rows[0], schema);
    }

    return null;
  }

  async save(user: User): Promise<User> {
    const tenantSchema = (user as UserWithTenantSchema).tenantSchema || TenantContextService.getTenantSchema() || 'public';
    const userId = user.id;

    if (!userId) return user;

    if (tenantSchema === 'public') {
      await this.dataSource.query(
        `UPDATE public.users SET 
           username = $1, 
           email = $2, 
           password = $3, 
           reset_password_token = $4, 
           reset_password_expires = $5
         WHERE id::text = $6`,
        [user.username, user.email, user.password, user.resetPasswordToken || null, user.resetPasswordExpires || null, userId]
      );
    } else if (TenantContextService.validateSchemaName(tenantSchema)) {
      await this.dataSource.query(
        `UPDATE "${tenantSchema}".users SET 
           username = $1, 
           email = $2, 
           password = $3, 
           reset_password_token = $4, 
           reset_password_expires = $5
         WHERE id::text = $6`,
        [user.username, user.email, user.password, user.resetPasswordToken || null, user.resetPasswordExpires || null, userId]
      );
    } else {
      throw new BadRequestException(`Esquema de organización inválido '${tenantSchema}'.`);
    }

    return user;
  }

  private withTenantSchema(user: User, tenantSchema: string): UserWithTenantSchema {
    return { ...user, tenantSchema };
  }
}


