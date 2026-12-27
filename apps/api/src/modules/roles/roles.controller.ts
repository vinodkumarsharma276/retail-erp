import type { FastifyRequest, FastifyReply } from 'fastify';
import { rolesService } from './roles.service.js';
import { ruleStatus } from './owner-protection.js';
import { getCurrentUserPermissions } from '../../middleware/permissions.js';
import { sendSuccess, sendError } from '../../utils/response.js';

export const rolesController = {
  async listGroups(request: FastifyRequest, reply: FastifyReply) {
    return sendSuccess(reply, await rolesService.listGroups(request.currentUser!.userId));
  },

  async listRoles(request: FastifyRequest, reply: FastifyReply) {
    return sendSuccess(reply, await rolesService.listRoles(request.currentUser!.userId));
  },

  async getRole(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const role = await rolesService.getRole(request.params.id);
    if (!role) return sendError(reply, 'Role not found', 404);
    return sendSuccess(reply, role);
  },

  async createRole(
    request: FastifyRequest<{ Body: { code: string; name: string; description?: string } }>,
    reply: FastifyReply,
  ) {
    return sendSuccess(reply, await rolesService.createRole(request.body), 201);
  },

  async updateRole(
    request: FastifyRequest<{
      Params: { id: string };
      Body: { name?: string; description?: string; isActive?: boolean };
    }>,
    reply: FastifyReply,
  ) {
    try {
      return sendSuccess(
        reply,
        await rolesService.updateRole(request.currentUser!.userId, request.params.id, request.body ?? {}),
      );
    } catch (e) {
      const message = (e as Error).message;
      return sendError(reply, message, message === 'Role not found' ? 404 : ruleStatus(e, 400));
    }
  },

  async deleteRole(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      await rolesService.deleteRole(request.params.id);
      return sendSuccess(reply, { ok: true });
    } catch (e) {
      return sendError(reply, (e as Error).message, 400);
    }
  },

  async setPermissions(
    request: FastifyRequest<{ Params: { id: string }; Body: { permissions: string[] } }>,
    reply: FastifyReply,
  ) {
    // A missing list would match every permission in the catalog.
    if (!Array.isArray(request.body?.permissions)) return sendError(reply, 'permissions must be a list', 400);
    try {
      const keys = await rolesService.setRolePermissions(
        request.currentUser!.userId,
        request.params.id,
        request.body.permissions,
      );
      return sendSuccess(reply, { permissions: keys });
    } catch (e) {
      return sendError(reply, (e as Error).message, ruleStatus(e, 500));
    }
  },

  async cloneRole(
    request: FastifyRequest<{
      Params: { id: string };
      Body: { code: string; name: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const role = await rolesService.cloneRole(
        request.currentUser!.userId,
        request.params.id,
        request.body.code,
        request.body.name,
      );
      return sendSuccess(reply, role, 201);
    } catch (e) {
      return sendError(reply, (e as Error).message, ruleStatus(e, 500));
    }
  },

  async listUsers(request: FastifyRequest, reply: FastifyReply) {
    const canResetPasswords = (await getCurrentUserPermissions(request)).includes('users.reset_password');
    return sendSuccess(reply, await rolesService.listUsers(request.currentUser!.userId, canResetPasswords));
  },

  async assignUserRole(
    request: FastifyRequest<{
      Params: { userId: string };
      Body: { roleId: string | null };
    }>,
    reply: FastifyReply,
  ) {
    // Leaving it out is a mistake, not a request to take the role away.
    if (request.body?.roleId === undefined) return sendError(reply, 'roleId is required', 400);
    try {
      const u = await rolesService.assignUserRole(
        request.currentUser!.userId,
        request.params.userId,
        request.body.roleId,
      );
      return sendSuccess(reply, { id: u.id, roleId: u.roleId, role: u.role });
    } catch (e) {
      return sendError(reply, (e as Error).message, ruleStatus(e, 400));
    }
  },

  async resetPassword(
    request: FastifyRequest<{
      Params: { userId: string };
      Body?: { password?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await rolesService.resetPassword(
        request.currentUser!.userId,
        request.params.userId,
        request.body?.password,
      );
      return sendSuccess(reply, result);
    } catch (e) {
      return sendError(reply, (e as Error).message, ruleStatus(e, 400));
    }
  },

  async getUserPermissions(
    request: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await rolesService.getUserPermissions(request.params.userId);
      return sendSuccess(reply, result);
    } catch (e) {
      const message = (e as Error).message;
      if (message === 'User not found') return sendError(reply, message, 404);
      return sendError(reply, message, 500);
    }
  },

  async setUserPermissions(
    request: FastifyRequest<{
      Params: { userId: string };
      Body: { grants?: string[]; denies?: string[] };
    }>,
    reply: FastifyReply,
  ) {
    try {
      if (!request.currentUser) {
        return sendError(reply, 'Authentication required', 401);
      }
      const result = await rolesService.setUserPermissionOverrides(
        request.params.userId,
        request.body.grants ?? [],
        request.body.denies ?? [],
        request.currentUser.userId,
      );
      return sendSuccess(reply, result);
    } catch (e) {
      return sendError(reply, (e as Error).message, ruleStatus(e, 400));
    }
  },
};
