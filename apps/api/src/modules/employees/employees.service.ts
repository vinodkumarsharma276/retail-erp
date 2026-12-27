import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma } from '@prisma/client';

/** The digits to look for when the search is a phone number (or part of one), else null. */
function phoneDigits(search: string): string | null {
  if (!/^[\d\s+()-]+$/.test(search)) return null;
  const digits = search.replace(/\D/g, '');
  return digits.length >= 3 ? digits.slice(-10) : null;
}

export const employeesService = {
  async list(shopIds: string[], filters: {
    skip: number;
    take: number;
    search?: string;
    status: 'active' | 'inactive' | 'all';
  }) {
    const where: Prisma.EmployeeWhereInput = {
      shopId: { in: shopIds },
      ...(filters.status === 'all' ? {} : { isActive: filters.status === 'active' }),
    };

    if (filters.search) {
      where.OR = [
        { designation: { contains: filters.search, mode: 'insensitive' } },
        { user: { fullName: { contains: filters.search, mode: 'insensitive' } } },
        { user: { username: { contains: filters.search, mode: 'insensitive' } } },
      ];
      const digits = phoneDigits(filters.search);
      if (digits) where.OR.push({ user: { phone: { contains: digits } } });
    }

    const [employees, totalItems] = await Promise.all([
      prisma.employee.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              fullName: true,
              role: true,
              phone: true,
              isActive: true,
            },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.employee.count({ where }),
    ]);

    return { employees, totalItems };
  },

  /** How many of `id` are in these shops: 0 or 1. */
  countInShops(id: string, shopIds: string[]) {
    return prisma.employee.count({ where: { id, shopId: { in: shopIds } } });
  },

  /** Active logins that can still be given a profile. */
  availableUsers() {
    return prisma.user.findMany({
      where: { isActive: true, employee: { is: null } },
      select: { id: true, username: true, fullName: true, role: true },
      orderBy: { fullName: 'asc' },
    });
  },

  async getById(id: string) {
    const employee = await prisma.employee.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            fullName: true,
            role: true,
            phone: true,
            email: true,
            isActive: true,
          },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
      },
    });

    return employee;
  },

  async create(shopId: string, data: {
    userId: string;
    designation?: string | null;
    dateOfJoining?: string | null;
    salary?: number | null;
    aadhaarNumber?: string | null;
    address?: string | null;
    emergencyContact?: string | null;
  }) {
    // Verify user exists and is not already linked to an employee
    const user = await prisma.user.findUnique({ where: { id: data.userId } });
    if (!user) {
      throw new Error('User not found');
    }

    const existingEmployee = await prisma.employee.findUnique({
      where: { userId: data.userId },
    });
    if (existingEmployee) {
      throw new Error('User is already linked to an employee record');
    }

    const employee = await prisma.employee.create({
      data: tenantStamped<Prisma.EmployeeUncheckedCreateInput>({
        userId: data.userId,
        shopId,
        designation: data.designation ?? null,
        dateOfJoining: data.dateOfJoining ? new Date(data.dateOfJoining) : null,
        salary: data.salary ?? null,
        aadhaarNumber: data.aadhaarNumber ?? null,
        address: data.address ?? null,
        emergencyContact: data.emergencyContact ?? null,
      }),
      include: {
        user: {
          select: {
            id: true,
            username: true,
            fullName: true,
            role: true,
          },
        },
      },
    });

    return employee;
  },

  async update(id: string, data: {
    designation?: string | null;
    dateOfJoining?: string | null;
    salary?: number | null;
    aadhaarNumber?: string | null;
    address?: string | null;
    emergencyContact?: string | null;
    isActive?: boolean;
  }) {
    const existing = await prisma.employee.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }

    const updateData: Record<string, unknown> = {};

    if (data.designation !== undefined) updateData.designation = data.designation;
    if (data.dateOfJoining !== undefined) {
      updateData.dateOfJoining = data.dateOfJoining ? new Date(data.dateOfJoining) : null;
    }
    if (data.salary !== undefined) updateData.salary = data.salary;
    if (data.aadhaarNumber !== undefined) updateData.aadhaarNumber = data.aadhaarNumber;
    if (data.address !== undefined) updateData.address = data.address;
    if (data.emergencyContact !== undefined) updateData.emergencyContact = data.emergencyContact;
    if (data.isActive !== undefined) updateData.isActive = data.isActive;

    const updated = await prisma.employee.update({
      where: { id },
      data: updateData,
      include: {
        user: {
          select: {
            id: true,
            username: true,
            fullName: true,
            role: true,
          },
        },
      },
    });

    return updated;
  },
};
