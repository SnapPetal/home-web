import {
  CfnDeletionPolicy,
  CfnOutput,
  RemovalPolicy,
  Stack,
  StackProps,
  Tags,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import { CONFIG } from "./config";

/**
 * CloudFormation stack name. The id passed in `bin/homeweb.ts` and the
 * deploy list in `.github/workflows/deploy.yml` must use this name.
 */
export const PERSONAL_DATABASE_STACK_NAME = "personal-database-stack";

/**
 * Logical ID for the imported database. `cdk import` maps this id to the
 * live relational database name. Do not rename it: CloudFormation treats a
 * logical-ID change as a delete plus a create.
 */
export const PERSONAL_DATABASE_LOGICAL_ID = "Database";

/**
 * App-level tags in `bin/homeweb.ts`. Removed below so this resource stays
 * untagged, matching the live database. Add a key here when a new app tag is
 * added there.
 */
const APP_TAGS = ["Project", "ManagedBy", "Environment"] as const;

/**
 * Existing Lightsail Postgres `personal-database` (account 664759038511,
 * us-east-1). This stack adopts that database. It does not create another.
 *
 * The live database was imported (`cdk import`, IMPORT_COMPLETE). A deploy
 * updates this stack. It does not create a second database. Keep the
 * logical ID `Database`. CloudFormation treats a logical-ID change as a
 * delete plus a create.
 *
 * MasterUserPassword is omitted. CloudFormation marks it optional, and it is
 * mutually exclusive with RotateMasterUserPassword. A value here is applied
 * on the next update with no interruption, which changes the master password.
 * RotateMasterUserPassword is omitted so Lightsail does not generate a new
 * password. RelationalDatabaseParameters and CaCertificateIdentifier are
 * omitted so this stack does not reset parameters or the certificate.
 *
 * These properties are Immutable in the CloudFormation resource specification.
 * Changing one replaces the database: RelationalDatabaseName,
 * AvailabilityZone, RelationalDatabaseBlueprintId, RelationalDatabaseBundleId,
 * MasterUsername, and MasterDatabaseName. DeletionPolicy and
 * UpdateReplacePolicy are Retain, so a replacement attempt keeps the old
 * database instead of deleting it. Retain does not cancel the replacement.
 * The deploy workflow's stack policy does: it denies Update:Replace and
 * Update:Delete on logical ID Database. Termination protection blocks
 * deleting the stack. The GitHub deploy role may call SetStackPolicy on
 * this stack so that step can run. server-bot-operator may call it on
 * this stack only.
 */
export class PersonalDatabaseStack extends Stack {
  public readonly database: lightsail.CfnDatabase;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
      description:
        "Imported Lightsail Postgres personal-database. Do not replace or delete.",
    });

    const db = CONFIG.personalDatabase;
    this.database = new lightsail.CfnDatabase(
      this,
      PERSONAL_DATABASE_LOGICAL_ID,
      {
        relationalDatabaseName: db.relationalDatabaseName,
        availabilityZone: db.availabilityZone,
        relationalDatabaseBlueprintId: db.blueprintId,
        relationalDatabaseBundleId: db.bundleId,
        masterUsername: db.masterUsername,
        masterDatabaseName: db.masterDatabaseName,
        publiclyAccessible: db.publiclyAccessible,
        backupRetention: db.backupRetention,
        preferredBackupWindow: db.preferredBackupWindow,
        preferredMaintenanceWindow: db.preferredMaintenanceWindow,
      },
    );
    this.database.overrideLogicalId(PERSONAL_DATABASE_LOGICAL_ID);
    this.database.cfnOptions.deletionPolicy = CfnDeletionPolicy.RETAIN;
    this.database.cfnOptions.updateReplacePolicy = CfnDeletionPolicy.RETAIN;
    this.database.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Remove wins over Tags.of(app) (priority 200 vs 100). With
    // @aws-cdk/core:explicitStackTags unconfigured-as-true, those tags are
    // not also stored as stack tags, so CloudFormation has nothing to
    // propagate onto the database.
    for (const key of APP_TAGS) {
      Tags.of(this).remove(key);
    }

    new CfnOutput(this, "RelationalDatabaseName", {
      value: db.relationalDatabaseName,
    });
    new CfnOutput(this, "DatabaseArn", {
      value: this.database.attrDatabaseArn,
    });
  }
}
