export interface CatalogMove {
  id: string;
  targetId: string;
  placement: 'before' | 'after';
}

export const catalogMoveSchema = {
  type: 'object' as const,
  required: ['id', 'targetId', 'placement'],
  properties: {
    id: { type: 'string' as const, format: 'uuid' },
    targetId: { type: 'string' as const, format: 'uuid' },
    placement: { type: 'string' as const, enum: ['before', 'after'] },
  },
};
