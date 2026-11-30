import { authenticateUser } from "../../middleware/token.js";
const assetPath=/^(?:[0-9]+\/|plans\/[0-9]+\/(?:comments\/)?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;
export function createMigrationExportHandler(db) {
    return async (req,res)=>{
        res.set({"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"});
        if(!req.user?.id||!req.sessionId)return res.status(401).json({success:false,error:"SESSION_REQUIRED"});
        try {
            const {data,error}=await db.from("at_migration_exports").select("payload,created_at,expires_at")
                .eq("owner_id",req.user.id).gt("expires_at",new Date().toISOString()).maybeSingle();
            if(error)throw Error("archive");
            if(!data||data.payload?.profile?.id!==req.user.id)return res.status(404).json({success:false,error:"ARCHIVE_UNAVAILABLE"});
            const archive={...data.payload,activity_assets:[],missing_activity_assets:[]};
            let size=Buffer.byteLength(JSON.stringify(archive));
            const paths=[...new Set(Array.isArray(archive.activity_asset_paths)?archive.activity_asset_paths:[])];
            for(const path of paths){
                if(typeof path!=="string"||!assetPath.test(path)){archive.missing_activity_assets.push({path,reason:"invalid_reference"});continue}
                const {data:file,error:downloadError}=await db.storage.from("activity-images").download(path);
                if(downloadError||!file){archive.missing_activity_assets.push({path,reason:"unavailable"});continue}
                const bytes=Buffer.from(await file.arrayBuffer());
                if(bytes.length>800000||size+Math.ceil(bytes.length/3)*4+200>4000000){archive.missing_activity_assets.push({path,reason:"size_limit"});continue}
                const encoded=bytes.toString("base64");size+=encoded.length+200;
                archive.activity_assets.push({path,content_type:"image/jpeg",base64:encoded});
            }
            res.set("Content-Disposition",'attachment; filename="AT-account-migration.json"');
            return res.type("application/json").send(JSON.stringify(archive,null,2));
        }catch{
            return res.status(503).json({success:false,error:"EXPORT_UNAVAILABLE"});
        }
    };
}
export default function migrationExportRoutes(app,db){
    app.get("/auth/account/migration-export",authenticateUser(db),createMigrationExportHandler(db));
}
