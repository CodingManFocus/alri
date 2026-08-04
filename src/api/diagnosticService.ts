import type { DoctorService } from "../application/doctor.js";
import type {
  AlriDiagnosticReport,
  AlriDiagnosticService,
} from "./alri.js";

export class DiagnosticService implements AlriDiagnosticService {
  public constructor(
    private readonly doctorService: Pick<DoctorService, "inspect">,
  ) {}

  public async inspect(): Promise<AlriDiagnosticReport> {
    return await this.doctorService.inspect();
  }
}
