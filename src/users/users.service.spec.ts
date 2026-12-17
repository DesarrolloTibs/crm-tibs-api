import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { TenantContextService } from '../tenancy/tenant-context.service';
import { User } from './entities/user.entity';
import { UsersService } from './users.service';

interface UserRow {
  id: string;
  username: string;
  email: string;
  role: string;
  isActive: boolean;
  profileImageUrl: string | null;
}

function createUsersTestHarness(initialUsers: UserRow[]) {
  const usersById = new Map<string, UserRow>(
    initialUsers.map((user) => [user.id, { ...user }]),
  );
  let activeLookupQueries = 0;

  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.trim();

    if (normalized.startsWith('ALTER TABLE')) {
      return [];
    }

    if (normalized.startsWith('UPDATE') && normalized.includes('SET "isActive" = $1')) {
      const nextActive = Boolean(params[0]);
      const userId = String(params[1] ?? '');
      const existing = usersById.get(userId);
      if (existing) {
        existing.isActive = nextActive;
      }
      return [];
    }

    if (normalized.startsWith('SELECT "isActive"')) {
      activeLookupQueries += 1;
      const userId = String(params[0] ?? '');
      const existing = usersById.get(userId);
      return existing ? [{ isActive: existing.isActive }] : [];
    }

    if (normalized.includes('FROM "org_demo".users')) {
      const userId = String(params[0] ?? '');
      const existing = usersById.get(userId);
      return existing ? [{ ...existing }] : [];
    }

    return [];
  });

  const dataSource = { query } as unknown as DataSource;
  const userRepository = {} as Repository<User>;
  const service = new UsersService(userRepository, dataSource);

  return {
    service,
    getActiveLookupCount: () => activeLookupQueries,
  };
}

describe('UsersService active-user guards', () => {
  it('assertActiveUser rejects missing users in the tenant schema', async () => {
    const { service } = createUsersTestHarness([]);

    await expect(
      TenantContextService.run({ tenantSchema: 'org_demo' }, () =>
        service.assertActiveUser('user-missing-1'),
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('assertActiveUser rejects inactive users', async () => {
    const { service } = createUsersTestHarness([
      {
        id: 'user-inactive-2',
        username: 'Ana Inactiva',
        email: 'ana@example.com',
        role: 'executive',
        isActive: false,
        profileImageUrl: null,
      },
    ]);

    await expect(
      TenantContextService.run({ tenantSchema: 'org_demo' }, () =>
        service.assertActiveUser('user-inactive-2'),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('assertActiveUser returns active users in the tenant schema', async () => {
    const { service } = createUsersTestHarness([
      {
        id: 'user-active-3',
        username: 'Luis Activo',
        email: 'luis@example.com',
        role: 'executive',
        isActive: true,
        profileImageUrl: null,
      },
    ]);

    const user = await TenantContextService.run({ tenantSchema: 'org_demo' }, () =>
      service.assertActiveUser('user-active-3'),
    );

    expect(user.id).toBe('user-active-3');
    expect(user.isActive).toBe(true);
  });

  it('isUserActiveCached caches lookups and invalidates on updateStatus', async () => {
    const { service, getActiveLookupCount } = createUsersTestHarness([
      {
        id: 'user-cache-4',
        username: 'Carla Cache',
        email: 'carla@example.com',
        role: 'executive',
        isActive: true,
        profileImageUrl: null,
      },
    ]);

    const first = await service.isUserActiveCached('user-cache-4', 'org_demo');
    const second = await service.isUserActiveCached('user-cache-4', 'org_demo');
    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(getActiveLookupCount()).toBe(1);

    await TenantContextService.run({ tenantSchema: 'org_demo' }, () =>
      service.updateStatus('user-cache-4', { isActive: false }),
    );

    const afterDeactivation = await service.isUserActiveCached('user-cache-4', 'org_demo');
    expect(afterDeactivation).toBe(false);
    expect(getActiveLookupCount()).toBe(2);
  });
});
