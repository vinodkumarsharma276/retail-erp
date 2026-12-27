import type { FastifyInstance } from 'fastify';
import { transfersController } from './transfers.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission, requireAnyPermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView, requireSingleShop } from '../../middleware/shop-view.js';
import { prisma } from '../../config/database.js';
import { validate } from '../../middleware/validate.js';
import { initiateTransferSchema } from './transfers.validation.js';

/** A transfer belongs to the shop it leaves and the shop it goes to. */
const inView = requireInView('Transfer not found in this shop', (id, shopIds) =>
  prisma.interShopTransfer.count({ where: { id, OR: [{ fromShopId: { in: shopIds } }, { toShopId: { in: shopIds } }] } }),
);
/** Goods are received by the shop they are going to. */
const comingHere = requireInView('No transfer to this shop was found', (id, shopIds) =>
  prisma.interShopTransfer.count({ where: { id, toShopId: { in: shopIds } } }),
);

export async function transferRoutes(app: FastifyInstance) {

  // List transfers involving the shops in view (as source or
  // destination). Shop-scoped so switching shops via the header dropdown
  // immediately changes the visible transfer book.
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('transfers.list')] }, transfersController.list as any);

  // Get incoming transfers for current shop (admin — shop-scoped)
  app.get('/incoming', { preHandler: [authenticate, shopScope, requireAnyPermission('transfers.list', 'transfers.receive')] }, transfersController.getIncoming as any);

  // Get single transfer detail (admin, accountant)
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('transfers.detail'), inView] }, transfersController.getById as any);

  // Initiate a transfer (admin only — shop-scoped, fromShopId = current shop)
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('transfers.initiate'), requireSingleShop('start the transfer'), validate(initiateTransferSchema)],
  }, transfersController.initiate as any);

  // Receive a transfer (admin only)
  app.put('/:id/receive', { preHandler: [authenticate, shopScope, requirePermission('transfers.receive'), comingHere] }, transfersController.receive as any);

  // Cancel a transfer (admin only)
  app.put('/:id/cancel', { preHandler: [authenticate, shopScope, requirePermission('transfers.cancel'), inView] }, transfersController.cancel as any);
}
