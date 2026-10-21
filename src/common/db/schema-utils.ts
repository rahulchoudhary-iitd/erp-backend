import { SchemaOptions } from 'mongoose';

/** JSON shape: `_id` -> `id`, no `__v`. Applied to every schema so the API never leaks Mongo internals. */
export const baseOptions: SchemaOptions = {
  timestamps: true,
  toJSON: {
    virtuals: false,
    versionKey: false,
    transform: (_doc: any, ret: any) => {
      ret.id = String(ret._id);
      delete ret._id;
      return ret;
    },
  },
};
