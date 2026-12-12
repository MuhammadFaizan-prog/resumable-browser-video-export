import {copyFileSync,mkdirSync} from "node:fs";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
const dir=fileURLToPath(new URL("../test/media-assets/",import.meta.url));
mkdirSync(dir,{recursive:true});
execFileSync("ffmpeg",["-nostdin","-v","error","-y","-f","lavfi","-i","testsrc2=size=640x360:rate=30","-t","2","-an","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-bf","0","-g","60","-keyint_min","60","-sc_threshold","0",dir+"segment-0.mp4"],{stdio:"inherit"});
copyFileSync(dir+"segment-0.mp4",dir+"segment-1.mp4");
