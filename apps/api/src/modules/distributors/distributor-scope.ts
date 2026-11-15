import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../config/database.js';

type ShopFilter = NonNullable<FastifyRequest['shopFilter']>;

/** The shops a request sees: the header's shop, or every shop it can reach in All Shops. */
export function shopsInView(sf: ShopFilter): string[] {
  return sf.allShops && sf.shopIds?.length ? sf.shopIds : [sf.shopId];
}

/**
 * A supplier belongs to one shop (each shop is its own GST entity), so a
 * supplier is only reachable from that shop, or from All Shops.
 */
export async function requireDistributorsInView(request: FastifyRequest, reply: FastifyReply) {
  const params = (request.params ?? {}) as { id?: string };
  const body = (request.body ?? {}) as { ids?: string[]; sourceIds?: string[]; targetId?: string };
  const ids = [
    ...(params.id ? [params.id] : []),
    ...(body.ids ?? []),
    ...(body.sourceIds ?? []),
    ...(body.targetId ? [body.targetId] : []),
  ];
  if (ids.length === 0) return;
  const unique = [...new Set(ids)];
  const found = await prisma.distributor.count({
    where: { id: { in: unique }, shopId: { in: shopsInView(request.shopFilter!) } },
  });
  if (found !== unique.length) {
    return reply.status(404).send({
      success: false,
      error: unique.length === 1 ? 'Distributor not found in this shop' : 'Some of those distributors are not in this shop',
    });
  }
}

/** Adding suppliers needs one shop chosen: the supplier is that shop's. */
export function singleShop(sf: ShopFilter): string | null {
  return sf.allShops ? null : sf.shopId;
}

export const CHOOSE_SHOP_MESSAGE = 'Choose a shop at the top first — each shop keeps its own distributors.';
