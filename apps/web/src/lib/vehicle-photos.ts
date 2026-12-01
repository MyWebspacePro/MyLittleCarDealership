import { api } from "./api";

export async function uploadVehiclePhoto(vehicleId: string, file: File) {
  const body = new FormData();
  body.append("file", file);
  return api(`/vehicles/${vehicleId}/photos`, { method: "POST", body });
}
