import { useQuery } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { api } from "../lib/api";
import { BODY_STYLE_LABELS } from "../lib/types";
import { Select } from "./ui";

const vehicleOptions = {
  make: [
    "Abarth", "Alfa Romeo", "Alpine", "Aston Martin", "Audi", "Bentley", "BMW", "BYD",
    "Cadillac", "Chevrolet", "Chrysler", "Citroën", "Cupra", "Dacia", "Daihatsu", "Dodge",
    "DS Automobiles", "Ferrari", "Fiat", "Ford", "Genesis", "Honda", "Hyundai", "Infiniti",
    "Isuzu", "Jaguar", "Jeep", "KGM", "Kia", "Lada", "Lamborghini", "Lancia", "Land Rover",
    "Lexus", "Lotus", "Lucid", "Maserati", "Mazda", "McLaren", "Mercedes-Benz", "MG", "MINI",
    "Mitsubishi", "Nissan", "Opel", "Peugeot", "Polestar", "Porsche", "Renault", "Rolls-Royce",
    "Saab", "SEAT", "Škoda", "Smart", "SsangYong", "Subaru", "Suzuki", "Tesla", "Toyota",
    "Volkswagen", "Volvo", "Andere Marke",
  ],
  fuel: ["Benzin", "Diesel", "Elektro", "Hybrid (Benzin)", "Hybrid (Diesel)", "Plug-in-Hybrid (Benzin)", "Plug-in-Hybrid (Diesel)", "Erdgas (CNG)", "Flüssiggas (LPG)", "Wasserstoff", "Sonstiger Treibstoff"],
  transmission: ["Automat", "Schaltgetriebe", "Halbautomatik"],
  color: ["Beige", "Blau", "Braun", "Gelb", "Gold", "Grau", "Grün", "Orange", "Rot", "Schwarz", "Silber", "Violett", "Weiss", "Mehrfarbig", "Andere Farbe"],
  bodyStyle: Object.keys(BODY_STYLE_LABELS),
  doorCount: ["2", "3", "4", "5"],
};

type VehicleField = keyof typeof vehicleOptions;

export function VehicleSelect({ field, value, required, emptyLabel, ...props }: Omit<ComponentProps<typeof Select>, "value" | "children"> & {
  field: VehicleField;
  value: string;
  emptyLabel?: string;
}) {
  const { data: imported } = useQuery({
    queryKey: ["vehicle-makes"],
    queryFn: () => api<string[]>("/public/vehicle-makes"),
    enabled: field === "make",
  });
  const choices = field === "make"
    ? [...new Map([...vehicleOptions.make, ...(imported ?? [])].map((name) => [name.toLocaleLowerCase("de-CH"), name])).values()]
        .sort((a, b) => a.localeCompare(b, "de-CH"))
    : vehicleOptions[field];

  return (
    <Select {...props} value={value} required={required}>
      <option value="">{emptyLabel ?? (required ? "Bitte wählen" : "Keine Angabe")}</option>
      {value && !choices.includes(value) ? <option value={value}>{value}</option> : null}
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {field === "bodyStyle" ? BODY_STYLE_LABELS[choice as keyof typeof BODY_STYLE_LABELS] : choice}
        </option>
      ))}
    </Select>
  );
}
