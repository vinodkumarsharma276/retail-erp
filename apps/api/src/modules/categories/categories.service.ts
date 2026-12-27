import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma, ProductCategory, CategoryAttribute } from '@prisma/client';
import { sameCategoryName } from '@retailerp/shared-utils';

interface CategoryTreeNode {
  id: string;
  name: string;
  slug: string;
  parentId: string | null;
  level: number;
  path: string;
  displayOrder: number;
  isLeaf: boolean;
  purchaseModes: string;
  icon: string | null;
  hsnCode: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  children: CategoryTreeNode[];
}

/** Raised when a category would be the second of its name in the same place. */
export class DuplicateCategoryError extends Error {}

/** A move that cannot be made, e.g. a category under its own sub-category. */
export class CategoryMoveError extends Error {}

/**
 * The sibling that already is what this category is about to become.
 *
 * Two types of the same name side by side split one kind of goods across two
 * rows — some products filed under the first, some under the second, both
 * showing in every picker, and nothing in the tree to say which is the real
 * one. So a name, and a slug, may appear only once among the categories that
 * sit together under the same parent.
 *
 * The database cannot see this on its own. Its unique index is on
 * (slug, parent_id), and Postgres counts two NULL parents as different
 * values, so nothing down there stops a second top-level row — which is
 * exactly where the shop adds most of its types.
 *
 * Switched-off categories count: re-adding one by name would leave two rows
 * wearing the same name, which is the muddle this guards against.
 */
export function siblingClash<T extends { id: string; name: string; slug: string }>(
  siblings: T[],
  candidate: { name: string; slug: string; exceptId?: string },
): T | null {
  const name = candidate.name.trim().toLowerCase();
  const slug = candidate.slug.trim().toLowerCase();
  return (
    siblings.find(
      (sibling) =>
        sibling.id !== candidate.exceptId &&
        (sibling.name.trim().toLowerCase() === name || sibling.slug.trim().toLowerCase() === slug),
    ) ?? null
  );
}

/** What to tell somebody who has just tried to add a type twice. */
export function clashMessage(
  clash: { name: string; isActive: boolean },
  parentName: string | null,
): string {
  const place = parentName ? ` under ${parentName}` : '';
  return clash.isActive
    ? `${clash.name} is already there${place}.`
    : `${clash.name} is already there${place}, switched off. Switch it back on rather than adding it again.`;
}

/** Stop before writing a category that would be the second of its name. */
async function assertNoSiblingClash(
  parentId: string | null,
  candidate: { name: string; slug: string; exceptId?: string },
) {
  const siblings = await prisma.productCategory.findMany({
    where: { parentId },
    select: { id: true, name: true, slug: true, isActive: true },
  });
  const clash = siblingClash(siblings, candidate);
  if (!clash) return;

  const parent = parentId
    ? await prisma.productCategory.findUnique({ where: { id: parentId }, select: { name: true } })
    : null;
  throw new DuplicateCategoryError(clashMessage(clash, parent?.name ?? null));
}

/**
 * Stop before adding a type the shop already has under this or another name,
 * wherever it sits: an "Almirah" is its "Furniture › Wardrobe". The families
 * the new one would sit in do not count, so "Fan" can hold a "Ceiling Fan".
 */
async function assertNotAlreadyListed(name: string, parentPath: string | null) {
  const all = await prisma.productCategory.findMany({ where: { isActive: true }, select: { name: true, path: true } });
  const holdsIt = (path: string) => parentPath === path || !!parentPath?.startsWith(`${path}.`);
  const same = all.find((category) => sameCategoryName(category.name, name) && !holdsIt(category.path));
  if (!same) return;

  const nameByPath = new Map(all.map((category) => [category.path, category.name]));
  const slugs = same.path.split('.');
  const place = slugs.map((slug, i) => nameByPath.get(slugs.slice(0, i + 1).join('.')) ?? slug).join(' › ');
  throw new DuplicateCategoryError(`${name} is already on the list as ${place}. Use that one, or confirm that you want both.`);
}

export const categoriesService = {
  async getTree(): Promise<CategoryTreeNode[]> {
    const all = await prisma.productCategory.findMany({
      where: { isActive: true },
      orderBy: [{ level: 'asc' }, { displayOrder: 'asc' }],
    });

    // Build tree in memory
    const nodeMap = new Map<string, CategoryTreeNode>();
    const roots: CategoryTreeNode[] = [];

    for (const cat of all) {
      nodeMap.set(cat.id, { ...cat, children: [] });
    }

    for (const cat of all) {
      const node = nodeMap.get(cat.id)!;
      if (cat.parentId && nodeMap.has(cat.parentId)) {
        nodeMap.get(cat.parentId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return roots;
  },

  async getById(id: string) {
    const category = await prisma.productCategory.findUnique({
      where: { id },
      include: {
        attributes: {
          where: { isActive: true },
          orderBy: { displayOrder: 'asc' },
        },
        parent: {
          select: { id: true, name: true, slug: true },
        },
      },
    });
    return category;
  },

  async create(data: {
    name: string;
    slug: string;
    parentId?: string | null;
    isLeaf?: boolean;
    icon?: string | null;
    hsnCode?: string;
    displayOrder?: number;
    purchaseModes?: string;
    allowSimilar?: boolean;
  }) {
    let level = 0;
    let path = data.slug;
    let parentPath: string | null = null;

    if (data.parentId) {
      const parent = await prisma.productCategory.findUnique({
        where: { id: data.parentId },
      });
      if (!parent) {
        throw new Error('Parent category not found');
      }
      level = parent.level + 1;
      parentPath = parent.path;
      path = `${parent.path}.${data.slug}`;
    }

    await assertNoSiblingClash(data.parentId ?? null, { name: data.name, slug: data.slug });
    if (!data.allowSimilar) await assertNotAlreadyListed(data.name, parentPath);

    const create = prisma.productCategory.create({
      data: tenantStamped<Prisma.ProductCategoryUncheckedCreateInput>({
        name: data.name,
        slug: data.slug,
        parentId: data.parentId ?? null,
        level,
        path,
        displayOrder: data.displayOrder ?? 0,
        isLeaf: data.isLeaf ?? false,
        icon: data.icon ?? null,
        hsnCode: data.hsnCode ?? null,
        // Billed unless the shop says otherwise, which is how goods arrive
        // for all but a few types.
        purchaseModes: data.purchaseModes ?? 'billed',
      }),
    });
    if (!data.parentId) return create;

    // As with a move: a family that gains a member is no longer a leaf.
    const [category] = await prisma.$transaction([
      create,
      prisma.productCategory.update({ where: { id: data.parentId }, data: { isLeaf: false } }),
    ]);
    return category;
  },

  async update(id: string, data: {
    purchaseModes?: string;
    name?: string;
    slug?: string;
    parentId?: string | null;
    isLeaf?: boolean;
    icon?: string | null;
    hsnCode?: string | null;
    displayOrder?: number;
    isActive?: boolean;
  }) {
    const existing = await prisma.productCategory.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }

    // If parentId or slug changed, recalculate level and path
    const updateData: Record<string, unknown> = { ...data };

    const newSlug = data.slug ?? existing.slug;
    const newParentId = data.parentId !== undefined ? data.parentId : existing.parentId;

    if (data.slug !== undefined || data.parentId !== undefined) {
      if (newParentId) {
        const parent = await prisma.productCategory.findUnique({
          where: { id: newParentId },
        });
        if (!parent) {
          throw new Error('Parent category not found');
        }
        // A category under itself, or under one of its own sub-categories,
        // would be a loop with no top.
        if (parent.id === id || parent.path.startsWith(`${existing.path}.`)) {
          throw new CategoryMoveError('A category cannot be moved under itself or one of its own sub-categories');
        }
        updateData.level = parent.level + 1;
        updateData.path = `${parent.path}.${newSlug}`;
      } else {
        updateData.level = 0;
        updateData.path = newSlug;
      }
    }

    // A rename, a new slug or a move can all land this category beside one
    // that is already what it is about to be.
    if (data.name !== undefined || data.slug !== undefined || data.parentId !== undefined) {
      await assertNoSiblingClash(newParentId, {
        name: data.name ?? existing.name,
        slug: newSlug,
        exceptId: id,
      });
    }

    const pathChanged = typeof updateData.path === 'string' && updateData.path !== existing.path;
    const moved = data.parentId !== undefined && newParentId !== existing.parentId;

    const updated = await prisma.$transaction(async (tx) => {
      const saved = await tx.productCategory.update({
        where: { id },
        data: updateData,
      });

      // Everything under it moves with it: "tv.led-tv" becomes
      // "electronics.tv.led-tv", one level deeper. Filters and the stock
      // list read the path, so a stale one would hide those units.
      if (pathChanged) {
        const below = await tx.productCategory.findMany({
          where: { path: { startsWith: `${existing.path}.` } },
          select: { id: true, path: true, level: true },
        });
        const shift = saved.level - existing.level;
        for (const child of below) {
          await tx.productCategory.update({
            where: { id: child.id },
            data: { path: saved.path + child.path.slice(existing.path.length), level: child.level + shift },
          });
        }
      }

      // A family that gains a member is no longer a leaf; one left empty is.
      if (moved) {
        if (newParentId) {
          await tx.productCategory.update({ where: { id: newParentId }, data: { isLeaf: false } });
        }
        if (existing.parentId) {
          const left = await tx.productCategory.count({
            where: { parentId: existing.parentId, isActive: true },
          });
          if (left === 0) {
            await tx.productCategory.update({ where: { id: existing.parentId }, data: { isLeaf: true } });
          }
        }
      }
      return saved;
    });

    return updated;
  },

  async softDelete(id: string) {
    const existing = await prisma.productCategory.findUnique({ where: { id } });
    if (!existing) {
      return null;
    }

    // Check if any products exist in this category
    const productCount = await prisma.product.count({
      where: { categoryId: id },
    });
    if (productCount > 0) {
      throw new Error(`Cannot delete category with ${productCount} product(s). Move or remove products first.`);
    }

    // Also check children categories
    const childCount = await prisma.productCategory.count({
      where: { parentId: id, isActive: true },
    });
    if (childCount > 0) {
      throw new Error(`Cannot delete category with ${childCount} active child category/categories. Delete children first.`);
    }

    const updated = await prisma.productCategory.update({
      where: { id },
      data: { isActive: false },
    });

    return updated;
  },

  /**
   * A category's attributes. With `includeSubcategories`, those of every
   * category under it too — the details a whole family such as "TV" is
   * described by — once per name, the nearest category's definition first.
   */
  async getAttributes(categoryId: string, includeSubcategories = false) {
    const category = await prisma.productCategory.findUnique({
      where: { id: categoryId },
    });
    if (!category) {
      return null;
    }

    if (!includeSubcategories) {
      return prisma.categoryAttribute.findMany({
        where: { categoryId, isActive: true },
        orderBy: { displayOrder: 'asc' },
      });
    }

    const family = await prisma.productCategory.findMany({
      where: { OR: [{ id: categoryId }, { path: { startsWith: `${category.path}.` } }] },
      select: { id: true, level: true },
    });
    const depth = new Map(family.map((c) => [c.id, c.level]));
    const attributes = await prisma.categoryAttribute.findMany({
      where: { categoryId: { in: family.map((c) => c.id) }, isActive: true },
    });
    attributes.sort(
      (a, b) => (depth.get(a.categoryId) ?? 0) - (depth.get(b.categoryId) ?? 0) || a.displayOrder - b.displayOrder,
    );
    const byName = new Map<string, (typeof attributes)[number]>();
    for (const attribute of attributes) {
      if (!byName.has(attribute.attributeName)) byName.set(attribute.attributeName, attribute);
    }
    return [...byName.values()];
  },

  async addAttribute(categoryId: string, data: {
    attributeName: string;
    attributeLabel: string;
    attributeType: string;
    isRequired?: boolean;
    validationRules?: unknown;
    options?: unknown;
    displayOrder?: number;
  }) {
    const category = await prisma.productCategory.findUnique({
      where: { id: categoryId },
    });
    if (!category) {
      throw new Error('Category not found');
    }

    const attribute = await prisma.categoryAttribute.create({
      data: tenantStamped<Prisma.CategoryAttributeUncheckedCreateInput>({
        categoryId,
        attributeName: data.attributeName,
        attributeLabel: data.attributeLabel,
        attributeType: data.attributeType as any,
        isRequired: data.isRequired ?? false,
        validationRules: data.validationRules ? data.validationRules as any : undefined,
        options: data.options ? data.options as any : undefined,
        displayOrder: data.displayOrder ?? 0,
      }),
    });

    return attribute;
  },

  async updateAttribute(attrId: string, data: {
    attributeName?: string;
    attributeLabel?: string;
    attributeType?: string;
    isRequired?: boolean;
    validationRules?: unknown;
    options?: unknown;
    displayOrder?: number;
    isActive?: boolean;
  }) {
    const existing = await prisma.categoryAttribute.findUnique({
      where: { id: attrId },
    });
    if (!existing) {
      return null;
    }

    const updated = await prisma.categoryAttribute.update({
      where: { id: attrId },
      data: data as any,
    });

    return updated;
  },

  async deleteAttribute(attrId: string) {
    const existing = await prisma.categoryAttribute.findUnique({
      where: { id: attrId },
    });
    if (!existing) {
      return null;
    }

    // Soft delete by marking inactive
    const updated = await prisma.categoryAttribute.update({
      where: { id: attrId },
      data: { isActive: false },
    });

    return updated;
  },
};
