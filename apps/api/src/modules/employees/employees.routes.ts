import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { employeesController } from './employees.controller.js';
import { employeesService } from './employees.service.js';
import { authenticate } from '../../middleware/auth.js';
import { requireAnyPermission, requirePermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView } from '../../middleware/shop-view.js';
import { validate } from '../../middleware/validate.js';
import { createEmployeeSchema, updateEmployeeSchema } from './employees.validation.js';

const PRIVATE_FIELDS = ['salary', 'aadhaarNumber'];

const inView = requireInView('Employee not found in this shop', employeesService.countInShops);

/**
 * Salary and Aadhaar can be written only by someone who can see them, or a
 * blank they were never shown would overwrite the real value.
 */
async function guardPrivateFields(request: FastifyRequest, reply: FastifyReply) {
  if (PRIVATE_FIELDS.some((field) => field in (request.body as object))) {
    return requirePermission('employees.view_private')(request, reply);
  }
}

/** Switching a profile on or off and editing its details are separate rights. */
async function guardUpdate(request: FastifyRequest, reply: FastifyReply) {
  const keys = Object.keys(request.body as object);
  if (keys.includes('isActive')) {
    await requirePermission('employees.deactivate')(request, reply);
    if (reply.sent) return;
  }
  if (keys.some((key) => key !== 'isActive')) {
    return requirePermission('employees.edit')(request, reply);
  }
}

export async function employeeRoutes(app: FastifyInstance) {
  // List employees (shops in view, paginated)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('employees.list')] }, employeesController.list as any);

  // Create employee (in the selected shop)
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('employees.create'), validate(createEmployeeSchema), guardPrivateFields],
  }, employeesController.create as any);

  // Logins that can be linked to a new profile
  app.get('/available-users', {
    preHandler: [authenticate, shopScope, requirePermission('employees.create'), requirePermission('users.list')],
  }, employeesController.availableUsers);

  // Get employee by ID
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('employees.list'), inView] }, employeesController.getById as any);

  // Update employee
  app.put('/:id', {
    preHandler: [
      authenticate, shopScope, requireAnyPermission('employees.edit', 'employees.deactivate'), inView,
      validate(updateEmployeeSchema), guardUpdate, guardPrivateFields,
    ],
  }, employeesController.update as any);
}
