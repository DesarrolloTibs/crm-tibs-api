import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindManyOptions, FindOptionsWhere, Repository, Brackets } from 'typeorm';
import { Client } from './entities/client.entity';
import { Company } from '../companies/entities/company.entity';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto, UpdateClientStatusDto } from './dto/update-client.dto';
import { PhoneUtils } from '../common/utils/phone.utils';
import { UsersService } from '../users/users.service';


@Injectable()
export class ClientsService {
  private readonly logger = new Logger(ClientsService.name);
  constructor(
    @InjectRepository(Client)
    private readonly clientRepository: Repository<Client>,
    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,
    private readonly usersService: UsersService,
  ) {}

  /**
   * Busca un cliente existente por número telefónico considerando prefijos internacionales y variantes de canal.
   */
  async findByPhone(phone: string | null | undefined): Promise<Client | null> {
    if (!phone) return null;
    const clean = PhoneUtils.cleanDigits(phone);
    if (!clean || clean.length < 7) return null;

    const variants = PhoneUtils.getPhoneVariants(phone);
    if (!variants || variants.length === 0) return null;

    const suffix = PhoneUtils.extractSubscriberSuffix(phone);

    const qb = this.clientRepository.createQueryBuilder('client')
      .leftJoinAndSelect('client.ejecutivo', 'ejecutivo')
      .leftJoinAndSelect('client.company', 'company');

    qb.where(
      new Brackets((inner) => {
        inner.where('client.telefono IN (:...variants)', { variants });
        if (suffix && suffix.length >= 8) {
          inner.orWhere("REGEXP_REPLACE(client.telefono, '[^0-9]', '', 'g') LIKE :suffix", { suffix: `%${suffix}` });
        }
      }),
    );

    return qb.getOne();
  }

  async create(createClientDto: CreateClientDto): Promise<Client> {
    if (createClientDto.ejecutivo_id) {
      await this.usersService.assertActiveUser(createClientDto.ejecutivo_id);
    }

    let companyId = createClientDto.companyId;

    // Si no tiene companyId pero tiene texto libre en empresa, creamos la empresa
    if (!companyId && createClientDto.empresa) {
      let company = await this.companyRepository.findOne({
        where: { nombre: createClientDto.empresa },
      });

      if (!company) {
        company = this.companyRepository.create({
          nombre: createClientDto.empresa,
          ejecutivo_id: createClientDto.ejecutivo_id,
        });
        company = await this.companyRepository.save(company);
        this.logger.log(`[ClientsService] Empresa "${company.nombre}" (ID: ${company.id}) creada automáticamente en BD y vinculada al contacto.`);
      } else {
        this.logger.log(`[ClientsService] Empresa existente "${company.nombre}" (ID: ${company.id}) encontrada y vinculada al contacto.`);
      }
      companyId = company.id;
    }

    const client = this.clientRepository.create({
      ...createClientDto,
      companyId: companyId || null,
    });
    const savedClient = await this.clientRepository.save(client);
    this.logger.log(`[ClientsService] Contacto "${savedClient.nombre} ${savedClient.apellido || ''}" guardado exitosamente (ID: ${savedClient.id} | companyId: ${savedClient.companyId || 'N/A'}).`);
    return savedClient;
  }

  findAll(): Promise<Client[]> {
 
    return this.clientRepository.find({
      relations: ['ejecutivo', 'company'],
      order: {
        empresa: 'ASC',
        nombre: 'ASC',
        apellido: 'ASC',
      },
    });
  }

  findAllActive(): Promise<Client[]> {
    return this.clientRepository.find({ where: { estatus: true }, relations: ['ejecutivo', 'company'] });
  }

  async findOne(id: string): Promise<Client> {
    const client = await this.clientRepository.findOne({ where: {id}, relations: ['ejecutivo', 'company'] });

    if (!client) {
      throw new NotFoundException(`Client with ID "${id}" not found`);
    }
    return client;
  }

  async update(id: string, updateClientDto: UpdateClientDto): Promise<Client> {
    if (updateClientDto.ejecutivo_id) {
      const existing = await this.findOne(id);
      if (updateClientDto.ejecutivo_id !== existing.ejecutivo_id) {
        await this.usersService.assertActiveUser(updateClientDto.ejecutivo_id);
      }
    }

    let companyId = updateClientDto.companyId;

    // Si no tiene companyId pero tiene texto libre en empresa, creamos la empresa
    if (!companyId && updateClientDto.empresa) {
      let company = await this.companyRepository.findOne({
        where: { nombre: updateClientDto.empresa },
      });

      if (!company) {
        company = this.companyRepository.create({
          nombre: updateClientDto.empresa,
          ejecutivo_id: updateClientDto.ejecutivo_id,
        });
        company = await this.companyRepository.save(company);
        this.logger.log(`[ClientsService] Empresa "${company.nombre}" (ID: ${company.id}) creada automáticamente en BD y vinculada al contacto.`);
      } else {
        this.logger.log(`[ClientsService] Empresa existente "${company.nombre}" (ID: ${company.id}) encontrada y vinculada al contacto.`);
      }
      companyId = company.id;
    }

    const client = await this.clientRepository.preload({
      id: id,
      ...updateClientDto,
      companyId: companyId !== undefined ? (companyId || null) : undefined,
    });
    if (!client) {
      throw new NotFoundException(`Client with ID "${id}" not found`);
    }
    const savedClient = await this.clientRepository.save(client);
    this.logger.log(`[ClientsService] Contacto "${savedClient.nombre} ${savedClient.apellido || ''}" guardado exitosamente (ID: ${savedClient.id} | companyId: ${savedClient.companyId || 'N/A'}).`);
    return savedClient;
  }

  async updateStatus(id: string, updateClientStatusDto: UpdateClientStatusDto): Promise<Client> {
    const client = await this.findOne(id);
    client.estatus = updateClientStatusDto.estatus;

    const savedClient = await this.clientRepository.save(client);
    this.logger.log(`[ClientsService] Contacto "${savedClient.nombre} ${savedClient.apellido || ''}" guardado exitosamente (ID: ${savedClient.id} | companyId: ${savedClient.companyId || 'N/A'}).`);
    return savedClient;
  }
}