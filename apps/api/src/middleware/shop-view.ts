import type { FastifyReply, FastifyRequest } from 'fastify';

type ShopFilter = NonNullable<FastifyRequest['shopFilter']>;

/** The shops a request sees: the header's shop, or every shop it can reach in All Shops. */
export function shopsInView(sf: ShopFilter): string[] {
  return sf.allShops && sf.shopIds?.length ? sf.shopIds : [sf.shopId];
}

/**
 * Refuses (404) a record addressed by ID that belongs to a shop outside the
 * request's view. `shopScope` only checks the shop the request names, not the
 * record's own, so use this after it on every by-ID route:
 *
 *   requireInView('Sale not found in this shop', (id, shopIds) =>
 *     prisma.saleRecord.count({ where: { id, shopId: { in: shopIds } } }))
 */
export function requireInView(
  notFound: string,
  count: (id: string, shopIds: string[], request: FastifyRequest) => Promise<number>,
  param = 'id',
) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const id = (request.params as Record<string, string>)[param];
    if ((await count(id, shopsInView(request.shopFilter!), request)) === 0) {
      return reply.status(404).send({ success: false, error: notFound });
    }
  };
}

/**
 * Refuses (400) adding a record in All Shops: it belongs to one shop, and
 * `shopFilter.shopId` is only the login shop then, which nobody chose.
 */
export function requireSingleShop(what: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.shopFilter!.allShops) {
      return reply.status(400).send({ success: false, error: `Choose a shop at the top first, then ${what}.` });
    }
  };
}
