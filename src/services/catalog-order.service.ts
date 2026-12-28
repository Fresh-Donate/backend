import type { Model, ModelStatic, Order, Transaction } from 'sequelize';
import { sequelize } from '@/config/database';
import { NotFoundError, ValidationError } from '@/core';
import type { CatalogMove } from '@/types/catalog-order';

export const catalogOrder: Order = [
  ['sortOrder', 'ASC NULLS FIRST'],
  ['createdAt', 'DESC'],
  ['id', 'ASC'],
];

export function withCatalogOrderLock<T>(
  tableName: string,
  run: (transaction: Transaction, table: string) => Promise<T>,
): Promise<T> {
  const table = sequelize.getQueryInterface().quoteIdentifier(tableName);
  return sequelize.transaction(async (transaction) => {
    // Keep the ordering snapshot stable across concurrent catalog writes.
    await sequelize.query(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`, { transaction });
    return run(transaction, table);
  });
}

export async function moveCatalogItem<M extends Model & { id: string }>(
  model: ModelStatic<M>,
  move: CatalogMove,
  order: Order = catalogOrder,
): Promise<string[]> {
  const id = move.id.toLowerCase();
  const targetId = move.targetId.toLowerCase();
  if (id === targetId) throw new ValidationError('Select a different item as the target');

  return withCatalogOrderLock(model.tableName, async (transaction, table) => {
    const rows = await model.findAll({ attributes: ['id'], order, transaction });
    const ids = rows.map((row) => row.id);
    const source = ids.indexOf(id);
    if (source === -1 || !ids.includes(targetId)) {
      throw new NotFoundError('An item in the requested order no longer exists');
    }

    ids.splice(source, 1);
    const target = ids.indexOf(targetId);
    const position = move.placement === 'before' ? target : target + 1;
    ids.splice(position, 0, id);
    if (position === source) return ids;

    await sequelize.query(`
      UPDATE ${table} AS item
      SET sort_order = ordered.position
      FROM unnest($1::uuid[]) WITH ORDINALITY AS ordered(id, position)
      WHERE item.id = ordered.id AND item.sort_order IS DISTINCT FROM ordered.position
    `, { bind: [ids], transaction });

    return ids;
  });
}
