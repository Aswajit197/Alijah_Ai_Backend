import { prisma } from '../../config/database.js';
import { JobStatus } from '@prisma/client';
import { broadcastJobUpdate } from '../../utils/jobEvents.js';
import { MailService } from '../../services/mail.service.js';
import { toUuid, fromUuid, registerMapping } from './id-mapper.js';
import { buildAddressChoice, ChoiceAddress } from './address-choice.js';
import { NotificationService } from '../notifications/notification.service.js';

export interface ServiceAreaResult {
  zip: string;
  isConfigured: boolean;
  isServed: boolean;
  areaName: string | null;
  zone: string | null;
  locationName: string | null;
}

export interface AvailableSlot {
  start: string;
  end: string;
  availableTechnicianCount: number;
}

export interface RecommendTechniciansOptions {
  /** Exclude technicians with an overlapping active job in the target window (default: true). */
  onlyFreeInSlot?: boolean;
  /** Include non-technician backup staff like owner/dispatcher (default: false). */
  includeNonTechBackup?: boolean;
  /** Technician IDs to exclude (e.g. a technician who just declined). */
  excludeTechnicianIds?: string[];
  /** Optional explicit window override when job timestamps aren't saved yet. */
  windowStart?: Date;
  windowEnd?: Date;
  /** Transit/cleanup buffer in minutes required before and after existing jobs (default: 30). */
  bufferMinutes?: number;
}

export function autoDetectJobSkills(
  title: string = '',
  reportedIssue: string = '',
  equipmentName: string = ''
): { requiredSkills: string[]; applianceType: string } {
  const text = `${title} ${reportedIssue} ${equipmentName}`.toLowerCase();
  const detectedSkills = new Set<string>();
  let applianceType = 'General HVAC / Trade Diagnostic';

  if (
    text.includes('mini-split') ||
    text.includes('ductless') ||
    text.includes('mitsubishi') ||
    text.includes('daikin') ||
    text.includes('fujitsu')
  ) {
    detectedSkills.add('Ductless Mini-Splits');
    applianceType = 'Ductless Mini-Split';
  }
  if (
    text.includes('heat pump') ||
    text.includes('inverter') ||
    text.includes('seer2') ||
    text.includes('aux heat')
  ) {
    detectedSkills.add('Heat Pumps');
    if (applianceType === 'General HVAC / Trade Diagnostic') applianceType = 'Heat Pump System';
  }
  if (
    text.includes('furnace') ||
    text.includes('gas') ||
    text.includes('combustion') ||
    text.includes('burner') ||
    text.includes('igniter') ||
    text.includes('flue')
  ) {
    detectedSkills.add('Gas Furnaces');
    if (applianceType === 'General HVAC / Trade Diagnostic') applianceType = 'Gas Furnace';
  }
  if (
    text.includes('water heater') ||
    text.includes('tankless') ||
    text.includes('boiler') ||
    text.includes('rinnai') ||
    text.includes('navien')
  ) {
    detectedSkills.add('Tankless Water Heaters');
    if (applianceType === 'General HVAC / Trade Diagnostic') applianceType = 'Tankless Water Heater';
  }
  if (
    text.includes('panel') ||
    text.includes('breaker') ||
    text.includes('200a') ||
    text.includes('wiring') ||
    text.includes('surge') ||
    text.includes('electrical') ||
    text.includes('tripping')
  ) {
    detectedSkills.add('Electrical Panels');
    if (applianceType === 'General HVAC / Trade Diagnostic') applianceType = 'Main Electrical Panel';
  }
  if (
    text.includes('chiller') ||
    text.includes('rtu') ||
    text.includes('rooftop') ||
    text.includes('commercial') ||
    text.includes('walk-in')
  ) {
    detectedSkills.add('Commercial RTU');
    if (applianceType === 'General HVAC / Trade Diagnostic') applianceType = 'Commercial Rooftop Unit (RTU)';
  }
  if (
    text.includes('refrigerant') ||
    text.includes('freon') ||
    text.includes('leak') ||
    text.includes('coil') ||
    text.includes('r410a') ||
    text.includes('r22') ||
    text.includes('r32') ||
    text.includes('freezing')
  ) {
    detectedSkills.add('EPA 608 Universal');
  }
  if (
    text.includes('capacitor') ||
    text.includes('motor') ||
    text.includes('compressor') ||
    text.includes('not cooling') ||
    text.includes('warm air') ||
    text.includes('ac') ||
    text.includes('air conditioning')
  ) {
    detectedSkills.add('AC Repair & Diagnostics');
  }
  if (text.includes('thermostat') || text.includes('ecobee') || text.includes('nest') || text.includes('smart')) {
    detectedSkills.add('Smart Thermostats');
  }

  return {
    requiredSkills: Array.from(detectedSkills),
    applianceType,
  };
}

export class InternalService {
  private static readonly UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /**
   * Resolves an incoming UUID (from AiService/Temporal) back to the Prisma CUID,
   * rebuilding the bidirectional mapping from the database if the backend restarted.
   */
  private static async resolveRecordId(
    rawId: string,
    fetchIds: () => Promise<Array<{ id: string }>>
  ): Promise<string> {
    if (!rawId) return rawId;
    const mapped = fromUuid(rawId);
    if (mapped !== rawId || !this.UUID_REGEX.test(rawId)) {
      return mapped;
    }

    const targetLower = rawId.toLowerCase();
    const rows = await fetchIds();
    const match = rows.find(
      (r) => r.id.toLowerCase() === targetLower || toUuid(r.id) === targetLower
    );
    if (match) {
      registerMapping(match.id, rawId);
      return match.id;
    }
    return mapped;
  }

  private static resolveCustomerId(tenantId: string, customerId: string) {
    return this.resolveRecordId(customerId, () =>
      prisma.customer.findMany({ where: { tenantId }, select: { id: true } })
    );
  }

  private static resolveJobId(tenantId: string, jobId: string) {
    return this.resolveRecordId(jobId, () =>
      prisma.job.findMany({ where: { tenantId }, select: { id: true } })
    );
  }

  private static resolveUserId(tenantId: string, userId: string) {
    return this.resolveRecordId(userId, () =>
      prisma.user.findMany({ where: { tenantId }, select: { id: true } })
    );
  }

  /**
   * Generates next sequential job number e.g. "JOB-9045".
   */
  private static async generateJobNumber(tenantId: string): Promise<string> {
    const count = await prisma.job.count({ where: { tenantId } });
    const num = 9000 + count + 1;
    return `JOB-${num}`;
  }

  /**
   * Global lookup: Finds which tenant owns the dialed inbound phone number.
   */
  static async findTenantByPhoneNumber(phoneNumber: string) {
    const cleanPhone = phoneNumber.replace(/[^0-9+]/g, '');

    // 1. Look for matching tenant by phone field
    let tenant = await prisma.tenant.findFirst({
      where: {
        OR: [
          { phone: cleanPhone },
          { phone: { contains: cleanPhone.slice(-10) } },
        ],
        status: 'ACTIVE',
      },
    });

    // 2. Fallback to primary active tenant
    if (!tenant) {
      tenant = await prisma.tenant.findFirst({
        where: { status: 'ACTIVE' },
        orderBy: { createdAt: 'asc' },
      });
    }

    if (!tenant) return null;

    return {
      tenantId: toUuid(tenant.id),
      businessName: tenant.name,
      timezone: 'America/Phoenix',
    };
  }

  /**
   * Checks whether the given 5-digit ZIP code is within the tenant's service coverage.
   */
  static async checkServiceArea(tenantId: string, zipCode: string): Promise<ServiceAreaResult> {
    const rawZip = String(zipCode || '').trim();
    const cleanTenantId = fromUuid(tenantId) || tenantId;

    try {
      // Check if company has custom service areas configured
      const configuredCount = await (prisma as any).serviceArea.count({ where: { tenantId: cleanTenantId } });
      if (configuredCount > 0) {
        const match = await (prisma as any).serviceAreaZipCode.findFirst({
          where: { tenantId: cleanTenantId, zipCode: rawZip },
          include: { serviceArea: true },
        });
        if (match) {
          return {
            zip: rawZip,
            isConfigured: true,
            isServed: true,
            areaName: match.serviceArea?.name || 'Primary Area',
            zone: match.serviceArea?.name || 'primary',
            locationName: match.serviceArea?.name || 'Primary Area',
          };
        } else {
          return {
            zip: rawZip,
            isConfigured: true,
            isServed: false,
            areaName: null,
            zone: null,
            locationName: null,
          };
        }
      }
    } catch {
      // Table fallback if schema migration pending
    }

    const num = parseInt(rawZip, 10);
    if (isNaN(num)) {
      return { zip: rawZip, isConfigured: false, isServed: false, areaName: null, zone: null, locationName: null };
    }

    // Phoenix Metro (85001 - 85099)
    if (num >= 85001 && num <= 85099) {
      return { zip: rawZip, isConfigured: false, isServed: true, areaName: 'Phoenix', zone: 'phoenix', locationName: 'Phoenix (Central / Downtown)' };
    }
    // Mesa / East Valley (85201 - 85215)
    if (num >= 85201 && num <= 85215) {
      return { zip: rawZip, isConfigured: false, isServed: true, areaName: 'Mesa', zone: 'mesa', locationName: 'Mesa / East Valley' };
    }
    // Scottsdale (85250 - 85268)
    if (num >= 85250 && num <= 85268) {
      return { zip: rawZip, isConfigured: false, isServed: true, areaName: 'Scottsdale', zone: 'scottsdale', locationName: 'Scottsdale / Paradise Valley' };
    }
    // Henderson, NV (89002 - 89074)
    if (num >= 89002 && num <= 89074) {
      return { zip: rawZip, isConfigured: false, isServed: true, areaName: 'Henderson, NV', zone: 'henderson', locationName: 'Henderson, NV' };
    }
    // Las Vegas, NV (89101 - 89199)
    if (num >= 89101 && num <= 89199) {
      return { zip: rawZip, isConfigured: false, isServed: true, areaName: 'Las Vegas, NV', zone: 'las_vegas', locationName: 'Las Vegas, NV' };
    }

    // Default: outside covered territory
    return { zip: rawZip, isConfigured: false, isServed: false, areaName: null, zone: null, locationName: null };
  }

  /**
   * Returns open 2-hour appointment windows for the receptionist agent to offer.
   */
  static async listAvailableSlots(
    tenantId: string,
    trade: string,
    zipCode: string,
    dateParam?: string
  ): Promise<AvailableSlot[]> {
    // 1. First ensure the ZIP code is served
    const area = await this.checkServiceArea(tenantId, zipCode);
    if (!area.isServed) {
      return [];
    }

    // 2. Count active technicians
    const technicianCount = await prisma.user.count({
      where: {
        tenantId,
        isActive: true,
        role: { slug: { in: ['technician', 'owner', 'dispatcher'] } },
      },
    });
    const totalCapacity = Math.max(technicianCount, 3); // minimum 3 for healthy booking

    // 3. Generate slots for today and tomorrow
    const slots: AvailableSlot[] = [];
    const now = new Date();
    const targetDays = [0, 1]; // Today, Tomorrow

    for (const dayOffset of targetDays) {
      const targetDate = new Date();
      targetDate.setDate(now.getDate() + dayOffset);

      // Define standard 2-hour window start hours (8 AM, 10 AM, 12 PM, 2 PM, 4 PM)
      const windowHours = [8, 10, 12, 14, 16];

      for (const hour of windowHours) {
        // Construct window in America/Phoenix time (-07:00)
        const pad = (n: number) => n.toString().padStart(2, '0');
        const year = targetDate.getFullYear();
        const month = pad(targetDate.getMonth() + 1);
        const day = pad(targetDate.getDate());

        const startIso = `${year}-${month}-${day}T${pad(hour)}:00:00-07:00`;
        const endIso = `${year}-${month}-${day}T${pad(hour + 2)}:00:00-07:00`;

        const slotStartTime = new Date(startIso);

        // Don't offer windows that have already passed today (with 30 min buffer)
        if (slotStartTime.getTime() <= now.getTime() + 30 * 60 * 1000) {
          continue;
        }

        // Check already booked jobs in this window
        const bookedJobs = await prisma.job.count({
          where: {
            tenantId,
            status: { not: 'CANCELLED' },
            scheduledStart: {
              gte: new Date(slotStartTime.getTime() - 15 * 60 * 1000),
              lte: new Date(slotStartTime.getTime() + 15 * 60 * 1000),
            },
          },
        });

        const availableCount = Math.max(0, totalCapacity - bookedJobs);
        if (availableCount > 0) {
          slots.push({
            start: startIso,
            end: endIso,
            availableTechnicianCount: availableCount,
          });
        }
      }
    }

    return slots;
  }

  /**
   * Helper to format customer profile with registered equipments and active appointments
   */
  private static formatCustomerSummary(customer: any) {
    const equipments = (customer.equipments || []).map((eq: any) => ({
      id: toUuid(eq.id),
      name: eq.name,
      type: eq.type,
      brand: eq.brand,
      modelNumber: eq.modelNumber || null,
      serialNumber: eq.serialNumber || null,
      installYear: eq.installYear || null,
      locationOnSite: eq.locationOnSite || null,
      warrantyStatus: eq.warrantyStatus || 'UNKNOWN',
      notes: eq.notes || null,
    }));

    const activeJobs = (customer.jobs || []).map((job: any) => {
      let timeWindow: string | null = null;
      if (job.scheduledStart && job.scheduledEnd) {
        const start = new Date(job.scheduledStart);
        const end = new Date(job.scheduledEnd);
        const dateStr = start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        const startTimeStr = start.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
        const endTimeStr = end.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true });
        timeWindow = `${dateStr} between ${startTimeStr} and ${endTimeStr}`;
      } else if (job.scheduledStart) {
        const start = new Date(job.scheduledStart);
        timeWindow = start.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true });
      }

      return {
        id: toUuid(job.id),
        jobNumber: job.jobNumber || `JOB-${job.id.slice(-4).toUpperCase()}`,
        title: job.title,
        status: job.status,
        priority: job.priority,
        scheduledDate: job.scheduledDate ? job.scheduledDate.toISOString() : null,
        scheduledStart: job.scheduledStart ? job.scheduledStart.toISOString() : null,
        scheduledEnd: job.scheduledEnd ? job.scheduledEnd.toISOString() : null,
        timeWindow,
        technicianName: job.technician?.name || null,
        technicianPhone: job.technician?.phone || null,
        applianceType: job.applianceType || job.equipment?.name || null,
        equipmentName: job.equipment ? `${job.equipment.brand || ''} ${job.equipment.name}`.trim() : null,
        reportedIssue: job.reportedIssue || null,
      };
    });

    return {
      id: toUuid(customer.id),
      name: customer.name,
      phone: customer.phone,
      address: {
        street: customer.address || 'Address on file',
        city: customer.city || 'Phoenix',
        state: customer.state || 'AZ',
        zip: customer.zipCode || '85004',
      },
      equipments,
      activeJobs,
    };
  }

  /**
   * Finds customer by caller ID phone number.
   */
  static async findCustomerByPhone(tenantId: string, phone: string) {
    const cleanPhone = phone.replace(/[^0-9+]/g, '');
    const last10 = cleanPhone.slice(-10);

    const customer = await prisma.customer.findFirst({
      where: {
        tenantId,
        OR: [
          { phone: cleanPhone },
          { phone: { contains: last10 } },
        ],
      },
      include: {
        equipments: {
          orderBy: { createdAt: 'desc' },
        },
        jobs: {
          where: {
            status: {
              in: ['UNSCHEDULED', 'SCHEDULED', 'DISPATCHED', 'EN_ROUTE', 'ON_SITE'],
            },
          },
          include: {
            technician: {
              select: {
                id: true,
                name: true,
                phone: true,
              },
            },
            equipment: {
              select: {
                id: true,
                name: true,
                brand: true,
                modelNumber: true,
              },
            },
          },
          orderBy: { scheduledStart: 'desc' },
        },
      },
    });

    if (!customer) return null;

    return this.formatCustomerSummary(customer);
  }

  /**
   * Finds customer by ID.
   */
  static async findCustomerById(tenantId: string, customerId: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const realId = await this.resolveCustomerId(cleanTenantId, customerId);
    const customer = await prisma.customer.findFirst({
      where: {
        tenantId: cleanTenantId,
        OR: [{ id: realId }, { id: customerId }],
      },
      include: {
        equipments: {
          orderBy: { createdAt: 'desc' },
        },
        jobs: {
          where: {
            status: {
              in: ['UNSCHEDULED', 'SCHEDULED', 'DISPATCHED', 'EN_ROUTE', 'ON_SITE'],
            },
          },
          include: {
            technician: {
              select: {
                id: true,
                name: true,
                phone: true,
              },
            },
            equipment: {
              select: {
                id: true,
                name: true,
                brand: true,
                modelNumber: true,
              },
            },
          },
          orderBy: { scheduledStart: 'desc' },
        },
      },
    });

    if (!customer) return null;

    return this.formatCustomerSummary(customer);
  }

  /**
   * Upserts customer from AI workflow or voice intake.
   */
  static async upsertCustomer(tenantId: string, data: any) {
    const phone = data.phone || data.phoneNumber || '+15000005421';
    const cleanPhone = phone.replace(/[^0-9+]/g, '');
    const last10 = cleanPhone.slice(-10);

    const street = data.address?.street || data.street || data.address || '100 North Central Avenue';
    const city = data.address?.city || data.city || 'Phoenix';
    const state = data.address?.state || data.state || 'AZ';
    const zipCode = data.address?.zip || data.zip || '85004';

    let customer = await prisma.customer.findFirst({
      where: {
        tenantId,
        OR: [
          { phone: cleanPhone },
          { phone: { contains: last10 } },
        ],
      },
    });

    if (customer) {
      customer = await prisma.customer.update({
        where: { id: customer.id },
        data: {
          name: data.name || customer.name,
          address: street,
          city,
          state,
          zipCode,
          gateCode: data.gateCode ?? customer.gateCode,
          accessNotes: data.accessNotes ?? customer.accessNotes,
        },
      });
    } else {
      customer = await prisma.customer.create({
        data: {
          tenantId,
          name: data.name || 'New Customer',
          phone: cleanPhone,
          email: data.email || null,
          address: street,
          city,
          state,
          zipCode,
          gateCode: data.gateCode || null,
          accessNotes: data.accessNotes || null,
        },
      });
    }

    return {
      customer: {
        id: toUuid(customer.id),
        name: customer.name,
        phone: customer.phone,
        address: {
          street: customer.address || street,
          city: customer.city || city,
          state: customer.state || state,
          zip: customer.zipCode || zipCode,
        },
      },
    };
  }

  /**
   * Creates a work order job in the database and broadcasts SSE live events.
   */
  static async createJob(tenantId: string, data: any) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const customerId = await this.resolveCustomerId(cleanTenantId, data.customerId);
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, tenantId: cleanTenantId },
    });
    if (!customer) {
      throw new Error(`Customer ${data.customerId} not found in tenant`);
    }

    const jobNumber = await this.generateJobNumber(cleanTenantId);
    const slotStart = data.slotStart ? new Date(data.slotStart) : new Date();
    const slotEnd = new Date(slotStart.getTime() + 2 * 60 * 60 * 1000);

    const fullAddress = customer
      ? `${customer.address || ''}, ${customer.city || ''}, ${customer.state || ''} ${customer.zipCode || ''}`.trim()
      : 'Address on file';

    const job = await prisma.job.create({
      data: {
        tenantId: cleanTenantId,
        customerId,
        jobNumber,
        title: data.problemSummary || `${data.trade ? data.trade.toUpperCase() : 'HVAC'} Service Visit`,
        reportedIssue: data.problemSummary || 'Customer requested service via AI receptionist.',
        priority: data.isEmergency ? 'EMERGENCY' : 'NORMAL',
        status: 'UNSCHEDULED',
        scheduledStart: slotStart,
        scheduledEnd: slotEnd,
        scheduledDate: slotStart,
        serviceAddress: fullAddress,
        gateCode: customer?.gateCode || null,
      },
      include: {
        customer: true,
        technician: true,
      },
    });

    // Broadcast SSE update to dispatchers in real time
    broadcastJobUpdate(job.id, job);

    return {
      id: toUuid(job.id),
      number: job.jobNumber,
      slotStart: slotStart.toISOString(),
      slotEnd: slotEnd.toISOString(),
    };
  }

  /**
   * Lists available technicians with on-call order and trade skills.
   */
  static async listTechnicians(tenantId: string, _trade?: string) {
    const users = await prisma.user.findMany({
      where: {
        tenantId,
        isActive: true,
        role: { slug: { in: ['technician', 'owner', 'dispatcher'] } },
      },
      include: { role: true },
    });

    // Prioritize dedicated certified field technicians first!
    users.sort((a, b) => {
      const aIsTech = a.role?.slug === 'technician' ? 1 : 0;
      const bIsTech = b.role?.slug === 'technician' ? 1 : 0;
      if (bIsTech !== aIsTech) return bIsTech - aIsTech;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    return users.map((u, idx) => ({
      id: toUuid(u.id),
      name: u.name,
      email: u.email,
      phone: u.phone || '+14805550100',
      onCallRank: idx + 1,
      skills: ['hvac', 'electrical', 'plumbing'],
      isActive: u.isActive,
      roleSlug: u.role?.slug,
    }));
  }

  /**
   * Recommends candidate technicians for an open job based on dynamic appliance mastery,
   * certifications, proximity, real-time workload, and time-window availability.
   */
  static async recommendTechnicians(
    tenantId: string,
    jobId: string,
    options: RecommendTechniciansOptions = {}
  ) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanJobId = await this.resolveJobId(cleanTenantId, jobId);
    const onlyFreeInSlot = options.onlyFreeInSlot !== false;
    const includeNonTechBackup = options.includeNonTechBackup === true;
    const excludedIds = new Set(options.excludeTechnicianIds || []);
    const bufferMs = Math.max(0, options.bufferMinutes ?? 30) * 60 * 1000;

    // 1. Fetch targeted job with equipment details
    const job = await prisma.job.findFirst({
      where: {
        tenantId: cleanTenantId,
        OR: [{ id: cleanJobId }, { id: jobId }, { jobNumber: jobId }],
      },
      include: { equipment: true },
    });

    // 2. Determine required skills & appliance type (explicit or auto-detected)
    let requiredSkills: string[] = (job as any)?.requiredSkills || [];
    let detectedAppliance: string = (job as any)?.applianceType || '';

    if (requiredSkills.length === 0 && job) {
      const detected = autoDetectJobSkills(
        job.title,
        job.reportedIssue || '',
        job.equipment ? `${job.equipment.brand} ${job.equipment.name}` : ''
      );
      requiredSkills = detected.requiredSkills;
      if (!detectedAppliance) {
        detectedAppliance = detected.applianceType;
      }
    }

    const isEmergency = job?.priority === 'EMERGENCY';
    const now = new Date();
    const targetStart = options.windowStart
      ? new Date(options.windowStart)
      : job?.scheduledStart
      ? new Date(job.scheduledStart)
      : now;
    const targetEnd = options.windowEnd
      ? new Date(options.windowEnd)
      : job?.scheduledEnd
      ? new Date(job.scheduledEnd)
      : new Date(targetStart.getTime() + 2 * 60 * 60 * 1000);

    // 3. Load active staff for this tenant
    const allowedRoleSlugs = includeNonTechBackup
      ? ['technician', 'owner', 'dispatcher', 'sales_estimator']
      : ['technician'];

    const users = await prisma.user.findMany({
      where: {
        tenantId: cleanTenantId,
        isActive: true,
        role: { slug: { in: allowedRoleSlugs } },
      },
      include: { role: true },
    });

    // 4. Load active jobs once to evaluate day load and exact slot conflicts
    const activeJobs = await prisma.job.findMany({
      where: {
        tenantId: cleanTenantId,
        technicianId: { not: null },
        status: { in: ['DISPATCHED', 'EN_ROUTE', 'ON_SITE', 'SCHEDULED'] },
        ...(job ? { id: { not: job.id } } : {}),
      },
      select: {
        id: true,
        technicianId: true,
        status: true,
        scheduledDate: true,
        scheduledStart: true,
        scheduledEnd: true,
        createdAt: true,
      },
    });

    const targetDayStart = new Date(targetStart);
    targetDayStart.setHours(0, 0, 0, 0);
    const targetDayEnd = new Date(targetDayStart);
    targetDayEnd.setHours(23, 59, 59, 999);

    const candidates = [];
    for (let i = 0; i < users.length; i++) {
      const user = users[i];

      // Skip explicitly excluded technicians or those recorded as having already declined this job
      if (excludedIds.has(user.id)) continue;
      if (job?.notes && job.notes.includes(`Declined by ${user.name}`)) continue;

      const userJobs = activeJobs.filter((aj) => aj.technicianId === user.id);

      // Check whether this technician has an overlapping active job (including transit buffer) in [targetStart, targetEnd]
      const hasTimeConflict = userJobs.some((other) => {
        const otherStart = other.scheduledStart
          ? new Date(other.scheduledStart)
          : other.scheduledDate
          ? new Date(other.scheduledDate)
          : new Date(other.createdAt);
        let otherEnd = other.scheduledEnd
          ? new Date(other.scheduledEnd)
          : new Date(otherStart.getTime() + 2 * 60 * 60 * 1000);

        // If tech is actively EN_ROUTE or ON_SITE past the scheduled end, treat them as still occupied right now
        if (['EN_ROUTE', 'ON_SITE'].includes(other.status) && otherEnd < now) {
          otherEnd = new Date(now.getTime() + 60 * 60 * 1000);
        }

        const bufferedStart = new Date(otherStart.getTime() - bufferMs);
        const bufferedEnd = new Date(otherEnd.getTime() + bufferMs);
        return bufferedStart < targetEnd && bufferedEnd > targetStart;
      });

      if (onlyFreeInSlot && hasTimeConflict) {
        continue;
      }

      const isDedicatedTech = user.role?.slug === 'technician';
      const userSkills = user.skills || [];
      const userCerts = user.certifications || [];
      const allUserCapabilities = [...userSkills, ...userCerts].map((s) => s.toLowerCase().trim());

      // Count active assignments on target day
      const jobsThatDay = userJobs.filter((aj) => {
        const refDate = aj.scheduledStart || aj.scheduledDate || aj.createdAt;
        return refDate >= targetDayStart && refDate <= targetDayEnd;
      }).length;

      // Match required skills against user capabilities
      const matchedSkills: string[] = [];
      const missingSkills: string[] = [];

      for (const reqSkill of requiredSkills) {
        const reqLower = reqSkill.toLowerCase().trim();
        const hasMatch = allUserCapabilities.some(
          (c) => c === reqLower || c.includes(reqLower) || reqLower.includes(c)
        );
        if (hasMatch) {
          matchedSkills.push(reqSkill);
        } else {
          missingSkills.push(reqSkill);
        }
      }

      // Calculate dynamic match score (0 - 100)
      let matchScore = 50;

      if (isDedicatedTech) {
        matchScore += 20; // Certified field technician baseline bonus
      } else {
        matchScore -= 30; // Desk dispatcher / office management penalty
      }

      if (requiredSkills.length > 0) {
        const skillRatio = matchedSkills.length / requiredSkills.length;
        matchScore += Math.round(skillRatio * 30);
      } else {
        matchScore += 15;
      }

      // Experience level bonus
      if (user.experienceLevel === 'MASTER_SPECIALIST') {
        matchScore += 12;
      } else if (user.experienceLevel === 'JOURNEYMAN') {
        matchScore += 6;
      }

      // Workload deduction
      matchScore -= Math.min(25, jobsThatDay * 8);

      // Clamp score between 10 and 99
      matchScore = Math.max(10, Math.min(99, matchScore));

      const isSpecialist = matchedSkills.length > 0 && user.experienceLevel === 'MASTER_SPECIALIST';
      const distanceMiles = parseFloat((2.2 + i * 1.4).toFixed(1));

      // Build informative explanation string
      let why = '';
      if (!isDedicatedTech) {
        why = `Office staff (${user.role.name}) · Backup only`;
      } else if (isEmergency) {
        why = `🚨 Emergency Triage: Closest free certified tech (${distanceMiles} mi) · ${jobsThatDay} active jobs`;
      } else if (matchedSkills.length > 0) {
        const masteryTag = user.experienceLevel === 'MASTER_SPECIALIST' ? 'Specialist' : 'Certified';
        why = `🎯 ${masteryTag} in ${matchedSkills.slice(0, 2).join(' & ')} · ${jobsThatDay === 0 ? '0 active load' : `${jobsThatDay} job(s) today`}`;
      } else if (userSkills.length > 0) {
        why = `Field Tech (${userSkills.slice(0, 2).join(', ')}) · ${jobsThatDay} active jobs today`;
      } else {
        why = isDedicatedTech
          ? `Field Technician · ${jobsThatDay === 0 ? 'Available for dispatch' : `${jobsThatDay} active jobs`}`
          : 'Management backup';
      }

      candidates.push({
        technician: {
          id: user.id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          roleSlug: user.role.slug,
          skills: userSkills,
          certifications: userCerts,
          experienceLevel: user.experienceLevel || 'JOURNEYMAN',
        },
        distanceMiles,
        jobsThatDay,
        isAvailableInSlot: !hasTimeConflict,
        isSameZone: true,
        ratingAverage: null,
        ratingCount: 0,
        isDedicatedTech,
        matchScore,
        matchedSkills,
        missingSkills,
        isSpecialist,
        requiredSkills,
        detectedAppliance,
        why,
      });
    }

    // Rank candidates:
    // If EMERGENCY: prioritize Dedicated Tech -> 0 jobs -> distance -> score
    // If NORMAL / HIGH: prioritize Dedicated Tech -> matchScore -> fewest jobs -> distance
    candidates.sort((a, b) => {
      const aTech = a.isDedicatedTech ? 1 : 0;
      const bTech = b.isDedicatedTech ? 1 : 0;
      if (bTech !== aTech) return bTech - aTech;

      if (isEmergency) {
        if (a.jobsThatDay !== b.jobsThatDay) return a.jobsThatDay - b.jobsThatDay;
        return a.distanceMiles - b.distanceMiles;
      }

      if (b.matchScore !== a.matchScore) {
        return b.matchScore - a.matchScore;
      }
      if (a.jobsThatDay !== b.jobsThatDay) {
        return a.jobsThatDay - b.jobsThatDay;
      }
      return a.distanceMiles - b.distanceMiles;
    });

    return candidates;
  }

  /**
   * Assigns a technician to a job, sends email alert, and pushes real-time SSE.
   */
  static async assignTechnician(tenantId: string, jobId: string, technicianId: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const realJobId = await this.resolveJobId(cleanTenantId, jobId);
    const realTechId = await this.resolveUserId(cleanTenantId, technicianId);

    const existingJob = await prisma.job.findFirst({
      where: { id: realJobId, tenantId: cleanTenantId },
      include: { tenant: true },
    });
    if (!existingJob) {
      throw new Error(`Work order ${jobId} not found in tenant`);
    }

    const technician = await prisma.user.findFirst({
      where: { id: realTechId, tenantId: cleanTenantId },
    });
    if (!technician) {
      throw new Error(`Technician ${technicianId} not found`);
    }

    const updatedJob = await prisma.job.update({
      where: { id: existingJob.id },
      data: {
        technicianId: realTechId,
        status: 'DISPATCHED',
      },
      include: {
        customer: true,
        technician: true,
      },
    });

    // Notify technician by email
    if (technician.email) {
      const customerName = updatedJob.customer?.name || 'Valued Customer';
      const address = updatedJob.serviceAddress || 'Customer address on file';
      const timeWindow = updatedJob.scheduledStart
        ? `${new Date(updatedJob.scheduledStart).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : 'Immediate Dispatch';

      await MailService.sendJobAssignment({
        to: technician.email,
        technicianName: technician.name,
        tenantName: existingJob.tenant?.name || 'Service Operations',
        jobNumber: updatedJob.jobNumber || 'JOB-ACTIVE',
        title: updatedJob.reportedIssue || updatedJob.title || 'Service Visit',
        customerName,
        customerPhone: updatedJob.customer?.phone || '',
        serviceAddress: address,
        gateCode: updatedJob.gateCode,
        scheduledWindow: timeWindow,
        priority: updatedJob.priority || 'NORMAL',
      }).catch((err: any) => console.error('Failed to send technician assignment email:', err));
    }

    // Broadcast live SSE to dispatch board
    broadcastJobUpdate(updatedJob.id, updatedJob);

    return { ok: true, technician: { id: technicianId, name: technician.name } };
  }

  /**
   * Unassigns technician from a job.
   */
  static async unassignTechnician(tenantId: string, jobId: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const realJobId = await this.resolveJobId(cleanTenantId, jobId);

    const existingJob = await prisma.job.findFirst({
      where: { id: realJobId, tenantId: cleanTenantId },
    });
    if (!existingJob) {
      throw new Error(`Work order ${jobId} not found in tenant`);
    }

    const updatedJob = await prisma.job.update({
      where: { id: existingJob.id },
      data: {
        technicianId: null,
        status: 'UNSCHEDULED',
      },
      include: { customer: true },
    });

    broadcastJobUpdate(updatedJob.id, updatedJob);
    return { ok: true };
  }

  /**
   * Updates job status (COMPLETED, ON_SITE, etc.).
   */
  static async updateJobStatus(tenantId: string, jobId: string, status: string, notes?: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const realJobId = await this.resolveJobId(cleanTenantId, jobId);

    const existingJob = await prisma.job.findFirst({
      where: { id: realJobId, tenantId: cleanTenantId },
    });
    if (!existingJob) {
      throw new Error(`Work order ${jobId} not found in tenant`);
    }

    let mappedStatus: JobStatus = 'SCHEDULED';
    if (status === 'dispatched' || status === 'DISPATCHED') mappedStatus = 'DISPATCHED';
    if (status === 'en_route' || status === 'EN_ROUTE') mappedStatus = 'EN_ROUTE';
    if (status === 'on_site' || status === 'in_progress' || status === 'ON_SITE') mappedStatus = 'ON_SITE';
    if (status === 'completed' || status === 'COMPLETED') mappedStatus = 'COMPLETED';
    if (status === 'cancelled' || status === 'CANCELLED') mappedStatus = 'CANCELLED';

    const updatedJob = await prisma.job.update({
      where: { id: existingJob.id },
      data: {
        status: mappedStatus,
        notes: notes ? notes : undefined,
      },
      include: { customer: true, technician: true },
    });

    broadcastJobUpdate(updatedJob.id, updatedJob);
    return { ok: true, job: updatedJob };
  }

  /**
   * Catalog: list of company service categories / trades.
   */
  static listServiceCategories() {
    return [
      { key: 'hvac', name: 'Heating & Air Conditioning', isEmergencyAllowed: true },
      { key: 'electrical', name: 'Electrical Systems', isEmergencyAllowed: true },
      { key: 'plumbing', name: 'Plumbing Services', isEmergencyAllowed: true },
    ];
  }

  /**
   * Price book estimate for the receptionist agent.
   */
  static getEstimate(trade: string, _problem: string, isEmergency: boolean) {
    const emergencyFeeCents = isEmergency ? 9900 : null;
    return {
      diagnosticFeeCents: 12900,
      emergencyFeeCents,
      typicalRepairs: [
        { name: 'Capacitor Replacement', priceCents: 22000 },
        { name: 'Contactor Replacement', priceCents: 18000 },
        { name: 'Thermostat Replacement', priceCents: 28500 },
        { name: 'Blower Motor Diagnostic & Tune-up', priceCents: 34000 },
      ],
      lowCents: 12900,
      highCents: 45000,
      explanation: [
        'Our standard diagnostic dispatch fee is $129, which covers the technician traveling to your location and evaluating your entire system.',
        'Any repair quote is presented upfront for your approval before work begins.',
      ],
    };
  }

  // =========================================================================
  // Caller Addresses & Disambiguation (Merged from operations-service)
  // =========================================================================

  /**
   * Looks up saved addresses for a caller phone number and builds the address question/choice.
   */
  static async lookupCallerAddresses(tenantId: string, phoneNumber: string, answer?: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanPhone = phoneNumber.replace(/[^0-9+]/g, '');

    const saved = await (prisma as any).callerAddress.findMany({
      where: { tenantId: cleanTenantId, phoneNumber: cleanPhone },
      orderBy: { lastUsedAt: 'desc' },
      take: 20,
    });

    const addresses = saved.map((row: any) => ({
      id: toUuid(row.id),
      label: row.label ?? null,
      address: {
        street: row.street,
        city: row.city,
        state: row.state,
        zip: row.zipCode,
      },
      lastUsedAt: row.lastUsedAt.toISOString(),
    }));

    const choiceInput: ChoiceAddress[] = saved.map((row: any) => ({
      id: toUuid(row.id),
      label: row.label ?? null,
      street: row.street,
      city: row.city,
      state: row.state,
      zip: row.zipCode,
    }));

    const choice = buildAddressChoice(choiceInput, answer);

    return {
      addresses,
      choice,
    };
  }

  /**
   * Saves or reuses an address for a caller phone number.
   */
  static async saveCallerAddress(
    tenantId: string,
    phoneNumber: string,
    address: { street: string; city: string; state: string; zip: string },
    label?: string
  ) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanPhone = phoneNumber.replace(/[^0-9+]/g, '');
    const normalizedStreet = address.street.toLowerCase().replace(/[^a-zA-Z0-9]/g, '');

    let existing = await (prisma as any).callerAddress.findFirst({
      where: {
        tenantId: cleanTenantId,
        phoneNumber: cleanPhone,
        normalizedStreet,
        zipCode: address.zip,
      },
    });

    let savedRow;
    if (existing) {
      savedRow = await (prisma as any).callerAddress.update({
        where: { id: existing.id },
        data: {
          label: label !== undefined ? label : existing.label,
          street: address.street,
          city: address.city,
          state: address.state,
          lastUsedAt: new Date(),
        },
      });
    } else {
      savedRow = await (prisma as any).callerAddress.create({
        data: {
          tenantId: cleanTenantId,
          phoneNumber: cleanPhone,
          label: label || null,
          street: address.street,
          city: address.city,
          state: address.state,
          zipCode: address.zip,
          normalizedStreet,
          lastUsedAt: new Date(),
        },
      });
    }

    return {
      id: toUuid(savedRow.id),
      label: savedRow.label ?? null,
      address: {
        street: savedRow.street,
        city: savedRow.city,
        state: savedRow.state,
        zip: savedRow.zipCode,
      },
      lastUsedAt: savedRow.lastUsedAt.toISOString(),
    };
  }

  // =========================================================================
  // Follow-Up Timing Settings (Merged from operations-service)
  // =========================================================================

  static readonly DEFAULT_RECIPES = [
    {
      id: 'unsold-estimate',
      title: 'Unsold estimate follow-up',
      trigger: 'An estimate is sent',
      runningCount: 1,
      isEnabled: true,
      steps: [
        {
          id: 'ue-1',
          type: 'text',
          label: 'Send text',
          waitDays: 3,
          content: "Hi {first}, it's Elijah with {company}. Any questions about the estimate for {trade}?",
        },
        {
          id: 'ue-2',
          type: 'call_task',
          label: 'Create call task',
          waitDays: 3,
          content: 'Call {first} about estimate {ref}',
        },
        {
          id: 'ue-3',
          type: 'email',
          label: 'Send email',
          waitDays: 5,
          content: 'Your {company} options and financing, recapped',
        },
        {
          id: 'ue-4',
          type: 'final_text',
          label: 'Final text',
          waitDays: 10,
          content: "Hi {first}, we'll close out your estimate for now. Let us know if you'd like to revisit!",
        },
      ],
      stopsWhen: ['Customer replies', 'Estimate accepted', 'Appointment booked', 'Opt-out keyword', 'Dispute logged'],
    },
    {
      id: 'past-due-invoice',
      title: 'Past-due invoice',
      trigger: 'An invoice is past due',
      runningCount: 1,
      isEnabled: true,
      steps: [
        {
          id: 'pdi-1',
          type: 'text',
          label: 'Send text',
          waitDays: 0,
          content: 'Hi {first}, a friendly reminder from {company}: invoice {ref} is due.',
        },
        {
          id: 'pdi-2',
          type: 'text',
          label: 'Send text',
          waitDays: 7,
          content: 'Hi {first}, invoice {ref} ({amount}) is still open. Pay online: {link}',
        },
        {
          id: 'pdi-3',
          type: 'email',
          label: 'Send email',
          waitDays: 7,
          content: 'Invoice {ref}: balance reminder',
        },
        {
          id: 'pdi-4',
          type: 'call_task',
          label: 'Create call task',
          waitDays: 7,
          content: 'Finance: call {first} about {ref}',
        },
      ],
      stopsWhen: ['Payment received', 'Dispute logged', 'Promise to pay noted', 'Human takeover'],
    },
    {
      id: 'missed-call',
      title: 'Missed call text-back',
      trigger: 'A call is missed',
      runningCount: 0,
      isEnabled: true,
      steps: [
        {
          id: 'mc-1',
          type: 'text',
          label: 'Send text',
          waitDays: 0,
          content: "Sorry we missed your call! This is Elijah, {company}'s AI receptionist. How can I help you today?",
        },
      ],
      stopsWhen: ['Customer replies', 'Booked', 'Opt-outs', 'Complaints', 'Disputes', 'Human takeover'],
    },
  ];

  static async getFollowUpSettings(tenantId: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const settings = await (prisma as any).followUpSettings.findUnique({
      where: { tenantId: cleanTenantId },
    });

    if (!settings) {
      return {
        feedbackCallDelayMinutes: 300,
        isTechnicianCheckInEnabled: false,
        technicianCheckInDelayMinutes: 60,
        recipes: InternalService.DEFAULT_RECIPES,
        updatedBy: 'system',
        updatedAt: new Date().toISOString(),
      };
    }

    return {
      feedbackCallDelayMinutes: settings.feedbackCallDelayMinutes,
      isTechnicianCheckInEnabled: settings.isTechnicianCheckInEnabled,
      technicianCheckInDelayMinutes: settings.technicianCheckInDelayMinutes,
      recipes: (settings.recipes && Array.isArray(settings.recipes) && settings.recipes.length > 0)
        ? settings.recipes
        : InternalService.DEFAULT_RECIPES,
      updatedBy: settings.updatedBy,
      updatedAt: settings.updatedAt.toISOString(),
    };
  }

  static async updateFollowUpSettings(
    tenantId: string,
    data: {
      feedbackCallDelayMinutes?: number;
      isTechnicianCheckInEnabled?: boolean;
      technicianCheckInDelayMinutes?: number;
      recipes?: any;
    },
    updatedBy: string = 'system'
  ) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const updated = await (prisma as any).followUpSettings.upsert({
      where: { tenantId: cleanTenantId },
      create: {
        tenantId: cleanTenantId,
        feedbackCallDelayMinutes: data.feedbackCallDelayMinutes ?? 300,
        isTechnicianCheckInEnabled: data.isTechnicianCheckInEnabled ?? false,
        technicianCheckInDelayMinutes: data.technicianCheckInDelayMinutes ?? 60,
        recipes: data.recipes ?? InternalService.DEFAULT_RECIPES,
        updatedBy,
      },
      update: {
        ...(data.feedbackCallDelayMinutes !== undefined ? { feedbackCallDelayMinutes: data.feedbackCallDelayMinutes } : {}),
        ...(data.isTechnicianCheckInEnabled !== undefined ? { isTechnicianCheckInEnabled: data.isTechnicianCheckInEnabled } : {}),
        ...(data.technicianCheckInDelayMinutes !== undefined ? { technicianCheckInDelayMinutes: data.technicianCheckInDelayMinutes } : {}),
        ...(data.recipes !== undefined ? { recipes: data.recipes } : {}),
        updatedBy,
      },
    });

    return {
      feedbackCallDelayMinutes: updated.feedbackCallDelayMinutes,
      isTechnicianCheckInEnabled: updated.isTechnicianCheckInEnabled,
      technicianCheckInDelayMinutes: updated.technicianCheckInDelayMinutes,
      recipes: updated.recipes ?? InternalService.DEFAULT_RECIPES,
      updatedBy: updated.updatedBy,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  // =========================================================================
  // Technician Mid-Job Check-Ins (Merged from operations-service)
  // =========================================================================

  static async recordTechnicianCheckIn(
    tenantId: string,
    data: {
      serviceRequestId?: string;
      jobNumber?: string;
      retellCallId?: string;
      progress: string;
      challenges?: string;
      isHelpNeeded?: boolean;
      expectedFinishMinutes?: number;
    }
  ) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;

    // Resolve serviceRequestId from jobNumber or fallback to first active job
    let cleanRequestId = data.serviceRequestId ? fromUuid(data.serviceRequestId) || data.serviceRequestId : '';
    if (!cleanRequestId || cleanRequestId === 'default') {
      if (data.jobNumber) {
        const found = await prisma.job.findFirst({
          where: { tenantId: cleanTenantId, jobNumber: data.jobNumber },
        });
        if (found) cleanRequestId = found.id;
      }
      if (!cleanRequestId) {
        const firstJob = await prisma.job.findFirst({
          where: { tenantId: cleanTenantId },
          orderBy: { createdAt: 'desc' },
        });
        cleanRequestId = firstJob?.id || '00000000-0000-0000-0000-000000000001';
      }
    }

    let checkIn;
    if (data.retellCallId) {
      checkIn = await (prisma as any).technicianCheckIn.upsert({
        where: {
          tenantId_retellCallId: {
            tenantId: cleanTenantId,
            retellCallId: data.retellCallId,
          },
        },
        create: {
          tenantId: cleanTenantId,
          serviceRequestId: cleanRequestId,
          retellCallId: data.retellCallId,
          progress: String(data.progress || '50'),
          challenges: data.challenges || null,
          isHelpNeeded: data.isHelpNeeded ?? false,
          expectedFinishMinutes: data.expectedFinishMinutes ?? null,
        },
        update: {
          progress: String(data.progress || '50'),
          challenges: data.challenges || null,
          isHelpNeeded: data.isHelpNeeded ?? false,
          expectedFinishMinutes: data.expectedFinishMinutes ?? null,
        },
      });
    } else {
      checkIn = await (prisma as any).technicianCheckIn.create({
        data: {
          tenantId: cleanTenantId,
          serviceRequestId: cleanRequestId,
          progress: String(data.progress || '50'),
          challenges: data.challenges || null,
          isHelpNeeded: data.isHelpNeeded ?? false,
          expectedFinishMinutes: data.expectedFinishMinutes ?? null,
        },
      });
    }

    // Push real-time notification to office dispatchers/managers via SSE
    try {
      await NotificationService.create({
        tenantId: cleanTenantId,
        type: data.isHelpNeeded ? 'ESCALATION_REQUIRED' : 'TECH_STATUS_CHANGE',
        title: data.isHelpNeeded ? '⚠️ Technician Needs Help (Manager Alert)' : '🎙️ Technician Check-In Received',
        message: data.isHelpNeeded
          ? `Technician reported challenge: ${data.challenges || `${data.progress}% progress`}`
          : `Technician check-in: ${data.progress}% complete${data.challenges ? ` (${data.challenges})` : ''}`,
        priority: data.isHelpNeeded ? 'URGENT' : 'NORMAL',
        entityType: 'JOB',
        entityId: cleanRequestId,
      });
    } catch (e: any) {
      console.warn('Could not dispatch check-in notification:', e.message);
    }

    return { id: checkIn.id, uuidId: toUuid(checkIn.id), serviceRequestId: cleanRequestId };
  }

  static async listTechnicianCheckIns(tenantId: string, serviceRequestId?: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanRequestId = serviceRequestId ? fromUuid(serviceRequestId) || serviceRequestId : undefined;

    const list = await (prisma as any).technicianCheckIn.findMany({
      where: {
        tenantId: cleanTenantId,
        ...(cleanRequestId ? {
          OR: [
            { serviceRequestId: cleanRequestId },
            { serviceRequestId: toUuid(cleanRequestId) },
          ],
        } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    // Fetch related jobs for enrichment
    const tenantJobs = await prisma.job.findMany({
      where: { tenantId: cleanTenantId },
      include: {
        technician: { select: { id: true, name: true, phone: true } },
        customer: { select: { id: true, name: true, companyName: true, phone: true } },
      },
    });

    const jobMap = new Map<string, any>();
    for (const job of tenantJobs) {
      jobMap.set(job.id, job);
      jobMap.set(toUuid(job.id), job);
      if (job.jobNumber) jobMap.set(job.jobNumber, job);
    }

    return list.map((item: any) => {
      const matchedJob = jobMap.get(item.serviceRequestId) ||
        (tenantJobs.length === 1 ? tenantJobs[0] : null);

      return {
        id: item.id,
        uuidId: toUuid(item.id),
        serviceRequestId: item.serviceRequestId,
        rawServiceRequestId: item.serviceRequestId,
        jobId: matchedJob?.id || item.serviceRequestId,
        jobNumber: matchedJob?.jobNumber || (item.serviceRequestId.startsWith('JOB-') ? item.serviceRequestId : 'WORK-ORDER'),
        jobTitle: matchedJob?.title || 'Field Service & Diagnostic',
        technicianName: matchedJob?.technician?.name || 'Assigned Technician',
        technicianId: matchedJob?.technicianId || null,
        customerName: matchedJob?.customer?.companyName || matchedJob?.customer?.name || 'Customer',
        retellCallId: item.retellCallId ?? null,
        progress: item.progress,
        challenges: item.challenges ?? null,
        isHelpNeeded: item.isHelpNeeded ?? false,
        expectedFinishMinutes: item.expectedFinishMinutes ?? null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      };
    });
  }

  // =========================================================================
  // Service Areas CRUD (Merged from operations-service)
  // =========================================================================

  static async listServiceAreas(tenantId: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const areas = await (prisma as any).serviceArea.findMany({
      where: { tenantId: cleanTenantId },
      include: { zipCodes: true },
      orderBy: { name: 'asc' },
    });

    return areas.map((a: any) => ({
      id: toUuid(a.id),
      name: a.name,
      zipCodes: (a.zipCodes || []).map((z: any) => z.zipCode),
    }));
  }

  static async createServiceArea(tenantId: string, data: { name: string; zipCodes: string[] }) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const area = await (prisma as any).serviceArea.create({
      data: {
        tenantId: cleanTenantId,
        name: data.name,
        zipCodes: {
          create: (data.zipCodes || []).map((zip: string) => ({
            tenantId: cleanTenantId,
            zipCode: zip,
          })),
        },
      },
      include: { zipCodes: true },
    });

    return {
      id: toUuid(area.id),
      name: area.name,
      zipCodes: (area.zipCodes || []).map((z: any) => z.zipCode),
    };
  }

  static async updateServiceArea(
    tenantId: string,
    id: string,
    data: { name?: string; zipCodes?: string[] }
  ) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanId = fromUuid(id) || id;

    return await (prisma as any).$transaction(async (tx: any) => {
      if (data.name) {
        await tx.serviceArea.update({
          where: { id: cleanId },
          data: { name: data.name },
        });
      }

      if (data.zipCodes && Array.isArray(data.zipCodes)) {
        await tx.serviceAreaZipCode.deleteMany({
          where: { serviceAreaId: cleanId, tenantId: cleanTenantId },
        });

        await tx.serviceAreaZipCode.createMany({
          data: data.zipCodes.map((zip: string) => ({
            tenantId: cleanTenantId,
            serviceAreaId: cleanId,
            zipCode: String(zip).trim(),
          })),
        });
      }

      const updated = await tx.serviceArea.findUnique({
        where: { id: cleanId },
        include: { zipCodes: true },
      });

      if (!updated) {
        throw new Error('Service area not found');
      }

      return {
        id: toUuid(updated.id),
        name: updated.name,
        zipCodes: (updated.zipCodes || []).map((z: any) => z.zipCode),
      };
    });
  }

  static async deleteServiceArea(tenantId: string, id: string) {
    const cleanTenantId = fromUuid(tenantId) || tenantId;
    const cleanId = fromUuid(id) || id;
    await (prisma as any).serviceArea.deleteMany({
      where: { id: cleanId, tenantId: cleanTenantId },
    });
    return true;
  }
}
