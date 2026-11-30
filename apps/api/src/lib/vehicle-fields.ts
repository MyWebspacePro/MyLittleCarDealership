import { BodyStyle } from "@prisma/client";
import { z } from "zod";

export const vehicleModelSchema = z.string().trim().min(1, "Modell fehlt").max(240);

export const vehicleSpecsSchema = {
  trimLevel: z.string().trim().max(120).transform((value) => value || null).nullable().optional(),
  bodyStyle: z.enum(BodyStyle).or(z.literal("").transform(() => null)).nullable().optional(),
  doorCount: z.union([
    z.number().int().min(2).max(6),
    z.enum(["2", "3", "4", "5", "6"]).transform(Number),
    z.literal("").transform(() => null),
  ]).nullable().optional(),
};
