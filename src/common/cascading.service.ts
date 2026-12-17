import {
  CommonServiceIds,
  getClient,
  IProjectPageService,
} from 'azure-devops-extension-api/Common';
import { WorkItemField } from 'azure-devops-extension-api/WorkItemTracking/WorkItemTracking';
import { WorkItemTrackingRestClient } from 'azure-devops-extension-api/WorkItemTracking/WorkItemTrackingClient';
import { IWorkItemFormService } from 'azure-devops-extension-api/WorkItemTracking/WorkItemTrackingServices';
import * as SDK from 'azure-devops-extension-sdk';
import flatten from 'lodash/flatten';
import intersectionWith from 'lodash/intersectionWith';
import uniq from 'lodash/uniq';
import {
  CascadeConfiguration,
  CascadeMap,
  ConditionMap,
  FieldOptions,
  FieldOptionsFlags,
  FieldOptionValue,
  IConditionalOption,
  ICascade,
} from './types';

type InvalidField = string;

/**
 * Compares picklist values case-insensitively, mirroring how Azure DevOps
 * treats picklist values.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (a == null || b == null) {
    return a === b;
  }
  return String(a).toLowerCase() === String(b).toLowerCase();
}

class CascadingFieldsService {
  private workItemService: IWorkItemFormService;
  private cascadeMap: CascadeMap;
  /**
   * Reverse index mapping a field that is only referenced inside conditional
   * options (`when` clauses) to the affected fields that must be re-evaluated
   * when that field changes.
   */
  private fieldDependents: Record<string, Set<string>>;

  public constructor(
    workItemService: IWorkItemFormService,
    cascadeConfiguration: CascadeConfiguration
  ) {
    this.workItemService = workItemService;
    this.fieldDependents = {};
    this.cascadeMap = this.createCascadingMap(cascadeConfiguration);
  }

  private createCascadingMap(cascadeConfiguration: CascadeConfiguration): CascadeMap {
    const cascadeMap: CascadeMap = {};
    if (typeof cascadeConfiguration === 'undefined') {
      return cascadeMap;
    }

    Object.entries(cascadeConfiguration).map(([fieldName, fieldValues]) => {
      let alters: string[] = [];
      Object.values(fieldValues).map((cascadeDefinitions) => {
        Object.entries(cascadeDefinitions).map(([field, optionValue]) => {
          alters.push(field);
          this.registerConditionDependents(field, optionValue);
        });
      });

      alters = uniq(alters);

      const cascade: ICascade = {
        alters,
        cascades: fieldValues,
      };

      cascadeMap[fieldName] = cascade;
    });
    return cascadeMap;
  }

  /**
   * Records that `affectedField` must be re-evaluated whenever any field used in
   * a conditional option's `when` clause changes.
   */
  private registerConditionDependents(affectedField: string, optionValue: FieldOptionValue): void {
    if (!this.isConditionalOptionList(optionValue)) {
      return;
    }
    optionValue.forEach((rule) => {
      Object.keys(rule.when).forEach((conditionField) => {
        if (!this.fieldDependents.hasOwnProperty(conditionField)) {
          this.fieldDependents[conditionField] = new Set<string>();
        }
        this.fieldDependents[conditionField].add(affectedField);
      });
    });
  }

  private isConditionalOptionList(
    optionValue: FieldOptionValue
  ): optionValue is IConditionalOption[] {
    return (
      Array.isArray(optionValue) &&
      optionValue.length > 0 &&
      typeof optionValue[0] === 'object' &&
      optionValue[0] !== null &&
      'when' in optionValue[0]
    );
  }

  /**
   * Evaluates a `when` clause against the current field values. All conditions
   * must be satisfied (logical AND).
   */
  private async evaluateCondition(condition: ConditionMap): Promise<boolean> {
    for (const [fieldName, expected] of Object.entries(condition)) {
      const currentValue = (await this.workItemService.getFieldValue(fieldName)) as string;
      if (typeof expected === 'object' && expected !== null && 'not' in expected) {
        if (valuesEqual(currentValue, expected.not)) {
          return false;
        }
      } else if (!valuesEqual(currentValue, expected)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Resolves the allowed values contributed by a single option definition.
   * Returns `null` when the definition contributes no constraint (e.g. no
   * conditional rule matched the current field values).
   */
  private async resolveFieldOptionValue(
    field: string,
    optionValue: FieldOptionValue
  ): Promise<string[] | null> {
    if (typeof optionValue === 'string') {
      if (optionValue === FieldOptionsFlags.All) {
        return (await this.workItemService.getAllowedFieldValues(field)).map((value) =>
          value.toString()
        );
      }
      return null;
    }

    if (this.isConditionalOptionList(optionValue)) {
      for (const rule of optionValue) {
        if (await this.evaluateCondition(rule.when)) {
          return this.resolveFieldOptionValue(field, rule.value);
        }
      }
      return null;
    }

    // Use the picklist's own casing so Azure DevOps recognizes the filtered values.
    const allowedValues = (await this.workItemService.getAllowedFieldValues(field)).map((value) =>
      value.toString()
    );
    return (optionValue as string[]).map(
      (value) => allowedValues.find((allowed) => valuesEqual(allowed, value)) ?? value
    );
  }

  /**
   * Finds the cascade options configured for a parent field value, preferring
   * an exact match over a case-insensitive one.
   */
  private findCascadeOptions(
    cascades: Record<string, FieldOptions>,
    fieldValue: string
  ): FieldOptions | undefined {
    if (fieldValue == null) {
      return undefined;
    }
    if (cascades.hasOwnProperty(fieldValue)) {
      return cascades[fieldValue];
    }
    const key = Object.keys(cascades).find((value) => valuesEqual(value, fieldValue));
    return key === undefined ? undefined : cascades[key];
  }

  private async validateFilterOrClean(fieldReferenceName: string): Promise<boolean> {
    const allowedValues: string[] = await (
      this.workItemService as any
    ).getFilteredAllowedFieldValues(fieldReferenceName);
    const fieldValue = (await this.workItemService.getFieldValue(fieldReferenceName)) as string;
    if (!allowedValues.some((value) => valuesEqual(value, fieldValue))) {
      return this.workItemService.setFieldValue(fieldReferenceName, '');
    }
  }

  public async resetAllCascades(): Promise<void[]> {
    const fields = flatten(Object.values(this.cascadeMap).map((value) => value.alters));
    const fieldsToReset = new Set<string>(fields);
    return Promise.all(
      Array.from(fieldsToReset).map(async (fieldName) => {
        const values = await this.workItemService.getAllowedFieldValues(fieldName);
        await (this.workItemService as any).filterAllowedFieldValues(fieldName, values);
      })
    );
  }

  private async prepareCascadeOptions(affectedFields: string[]): Promise<FieldOptions> {
    const fieldValues: FieldOptions = {};

    await Promise.all(
      flatten(
        affectedFields.map((field) => {
          return Object.entries(this.cascadeMap).map(async ([alterField, cascade]) => {
            if (cascade.alters.includes(field)) {
              const fieldValue = (await this.workItemService.getFieldValue(alterField)) as string;
              const optionsForValue = this.findCascadeOptions(cascade.cascades, fieldValue);
              if (!optionsForValue || !optionsForValue.hasOwnProperty(field)) {
                return;
              }
              const cascadeOptions = await this.resolveFieldOptionValue(
                field,
                optionsForValue[field]
              );
              if (cascadeOptions === null) {
                return;
              }
              if (fieldValues.hasOwnProperty(field)) {
                fieldValues[field] = intersectionWith<string, string>(
                  fieldValues[field] as string[],
                  cascadeOptions,
                  valuesEqual
                );
              } else {
                fieldValues[field] = cascadeOptions;
              }
            }
          });
        })
      )
    );
    return fieldValues;
  }

  public async cascadeAll(): Promise<void[][]> {
    return Promise.all(
      Object.keys(this.cascadeMap).map(async (field) => this.performCascading(field))
    );
  }

  public async performCascading(changedFieldReferenceName: string): Promise<void[]> {
    const affectedFields = new Set<string>();

    if (this.cascadeMap.hasOwnProperty(changedFieldReferenceName)) {
      this.cascadeMap[changedFieldReferenceName].alters.forEach((field) =>
        affectedFields.add(field)
      );
    }

    if (this.fieldDependents.hasOwnProperty(changedFieldReferenceName)) {
      this.fieldDependents[changedFieldReferenceName].forEach((field) => affectedFields.add(field));
    }

    if (affectedFields.size === 0) {
      return;
    }

    const fieldValues = await this.prepareCascadeOptions(Array.from(affectedFields));

    return Promise.all(
      Array.from(affectedFields).map(async (fieldName) => {
        // A field without a matching cascade rule offers no allowed values.
        const values = fieldValues.hasOwnProperty(fieldName) ? fieldValues[fieldName] : [];
        await (this.workItemService as any).filterAllowedFieldValues(fieldName, values);
        await this.validateFilterOrClean(fieldName);
      })
    );
  }
}

interface ICascadeValidatorError {
  description: string;
}

class CascadeValidationService {
  private cachedFields: WorkItemField[];

  public async validateCascades(cascades: CascadeConfiguration): Promise<null | InvalidField[]> {
    const projectInfoService = await SDK.getService<IProjectPageService>(
      CommonServiceIds.ProjectPageService
    );
    const project = await projectInfoService.getProject();

    if (this.cachedFields == null) {
      const witRestClient = await getClient(WorkItemTrackingRestClient);
      const fields = await witRestClient.getFields(project.id);
      this.cachedFields = fields;
    }
    const fieldList = this.cachedFields.map((field) => field.referenceName);

    // Check fields correctness for config root
    let invalidFieldsTotal = Object.keys(cascades).filter((field) => !fieldList.includes(field));

    // Check fields on the lower level of config
    Object.values(cascades).map((fieldValues) => {
      Object.values(fieldValues).map((innerFields) => {
        const invalidFields = Object.keys(innerFields).filter(
          (field) => !fieldList.includes(field)
        );
        invalidFieldsTotal = [...invalidFieldsTotal, ...invalidFields];

        // Check fields referenced inside conditional option `when` clauses
        Object.values(innerFields).map((optionValue) => {
          if (
            Array.isArray(optionValue) &&
            optionValue.length > 0 &&
            typeof optionValue[0] === 'object' &&
            optionValue[0] !== null &&
            'when' in optionValue[0]
          ) {
            (optionValue as IConditionalOption[]).map((rule) => {
              const invalidConditionFields = Object.keys(rule.when || {}).filter(
                (field) => !fieldList.includes(field)
              );
              invalidFieldsTotal = [...invalidFieldsTotal, ...invalidConditionFields];
            });
          }
        });
      });
    });

    if (invalidFieldsTotal.length > 0) {
      return invalidFieldsTotal;
    }

    return null;
  }
}

export { CascadingFieldsService, CascadeValidationService, ICascadeValidatorError };

