package resourcers

import (
	"context"
	"fmt"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"go.uber.org/zap"
	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/rand"
	batchv1client "k8s.io/client-go/kubernetes/typed/batch/v1"
	"k8s.io/client-go/rest"
)

// cronJobManualJobPrefixLimit keeps generated Job names within 63 characters:
// 50 + len("-manual-") + 5 random characters.
const cronJobManualJobPrefixLimit = 50

// CronJobResourcer wraps KubernetesResourcerBase and adds CronJob actions:
// trigger (run now), suspend and resume.
type CronJobResourcer struct {
	*KubernetesResourcerBase[MetaAccessor]
	log *zap.SugaredLogger
}

// NewCronJobResourcer creates a CronJobResourcer for batch::v1::CronJob.
func NewCronJobResourcer(logger *zap.SugaredLogger, opts ...Option) *CronJobResourcer {
	base := NewKubernetesResourcerBase[MetaAccessor](
		logger,
		batchv1.SchemeGroupVersion.WithResource("cronjobs"),
		opts...,
	)
	return &CronJobResourcer{
		KubernetesResourcerBase: base,
		log:                     logger.Named("CronJobResourcer"),
	}
}

func (c *CronJobResourcer) GetActions(
	_ context.Context,
	_ *clients.ClientSet,
) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{
		{
			ID:           "trigger",
			Keywords:     []string{"run", "manual"},
			Label:        "Run Now",
			Description:  "Create a Job from this CronJob's job template immediately",
			Icon:         "play",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "scheduling",
			Order:        10,
			Presentation: &sdkaction.Presentation{Primary: true},
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
		},
		{
			ID:           "suspend",
			Keywords:     []string{"pause"},
			Label:        "Suspend",
			Description:  "Stop scheduling new Jobs for this CronJob",
			Icon:         "pause",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "scheduling",
			Order:        20,
			Availability: specFlagAvailability("kubernetes.object.v1/batch/v1", "suspend", sdkaction.ConditionNotEquals, "The CronJob is already suspended."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
		{
			ID:           "resume",
			Label:        "Resume",
			Description:  "Resume scheduling Jobs for this CronJob",
			Icon:         "play",
			Scope:        sdkaction.ScopeInstance,
			Effect:       sdkaction.EffectWrite,
			Group:        "scheduling",
			Order:        30,
			Availability: specFlagAvailability("kubernetes.object.v1/batch/v1", "suspend", sdkaction.ConditionEquals, "The CronJob is not suspended."),
			ParamsSchema: &sdkaction.Schema{AdditionalProperties: new(false)},
			Preview:      sdkaction.PreviewDryRun,
		},
	}, nil
}

func (c *CronJobResourcer) ExecuteAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (result resource.Value, resultErr error) {
	switch input.Action {
	case "trigger", "suspend", "resume":
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
	ctx, telemetry := startNativeActionTelemetry(ctx, c.log, "cronjob", input)
	defer func() { telemetry.finish(resultErr) }()
	switch input.Action {
	case "trigger":
		return c.executeTrigger(ctx, client, input, telemetry)
	case "suspend":
		return c.executeSuspend(ctx, client, input, true, telemetry)
	case "resume":
		return c.executeSuspend(ctx, client, input, false, telemetry)
	default:
		return resource.Value{}, fmt.Errorf("unknown action: %s", input.Action)
	}
}

// PreviewAction answers a dry run of suspend and resume: the patch the write sends,
// sent with a server-side dry run. It is served for exactly the actions whose
// descriptor declares a preview, and never calls ExecuteAction. Run Now (trigger)
// creates a Job, which is not a patch, and declares none.
func (c *CronJobResourcer) PreviewAction(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
) (preview sdkaction.Preview, resultErr error) {
	ctx, telemetry := startPreviewTelemetry(ctx, c.log, "cronjob", input)
	defer func() { telemetry.finish(resultErr) }()
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return sdkaction.Preview{}, scopeErr
	}
	var patch nativePatch
	switch input.Action {
	case "suspend":
		patch = suspendPatch(input, true)
	case "resume":
		patch = suspendPatch(input, false)
	default:
		return sdkaction.Preview{}, resource.NewError("UNSUPPORTED", "This action does not answer a dry run")
	}
	telemetry.stage, telemetry.operation = "patching", "dry_run_cronjob"
	return previewPatch(ctx, client.KubeClient.BatchV1().CronJobs(namespace), c.GroupVersionResource(),
		input.Reference.Address.ID, k8stypes.StrategicMergePatchType, patch)
}

func (c *CronJobResourcer) executeTrigger(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	telemetry *nativeActionTelemetry,
) (resource.Value, error) {
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	telemetry.stage, telemetry.operation = "fetching", "get_cronjob"
	cj, err := client.KubeClient.BatchV1().CronJobs(namespace).Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
	if err != nil {
		// Here and below: the Job was not asked for yet, so nothing was written.
		return resource.Value{}, resource.WriteRefused(fmt.Errorf("failed to get cronjob %s: %w", input.Reference.Address.ID, err))
	}
	if err := nativeActionObjectMatches(input, cj); err != nil {
		return resource.Value{}, resource.WriteRefused(err)
	}
	if err := ctx.Err(); err != nil {
		return resource.Value{}, resource.WriteRefused(err)
	}
	telemetry.stage, telemetry.operation = "creating", "create_job"
	job := cronJobManualJob(cj)
	batch := client.KubeClient.BatchV1()
	var restClient rest.Interface
	if typed, ok := batch.(*batchv1client.BatchV1Client); ok {
		restClient = typed.RESTClient()
	}
	writeCtx, attempt := trackKubeWrite(ctx, restClient)
	created, err := batch.Jobs(namespace).Create(writeCtx, job, metav1.CreateOptions{})
	if err != nil {
		return resource.Value{}, classifyKubeWriteError(attempt,
			fmt.Errorf("failed to create job from cronjob %s: %w", cj.Name, err),
			"The cluster may have created the Job, but did not confirm it.",
		)
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success":   true,
		"message":   fmt.Sprintf("Job %s created from cronjob %s", created.Name, cj.Name),
		"job":       created.Name,
		"namespace": created.Namespace,
	})
}

// cronJobManualJob builds a manual Job from the CronJob's job template, like
// `kubectl create job --from=cronjob/<name>`, except that the owner reference
// is a controller reference (Controller and BlockOwnerDeletion set).
func cronJobManualJob(cj *batchv1.CronJob) *batchv1.Job {
	prefix := cj.Name
	if len(prefix) > cronJobManualJobPrefixLimit {
		// Trimming '.' and '-' keeps the truncated prefix DNS-1123 valid.
		prefix = strings.TrimRight(prefix[:cronJobManualJobPrefixLimit], ".-")
	}
	annotations := make(map[string]string, len(cj.Spec.JobTemplate.Annotations)+1)
	for key, value := range cj.Spec.JobTemplate.Annotations {
		annotations[key] = value
	}
	annotations["cronjob.kubernetes.io/instantiate"] = "manual"
	labels := make(map[string]string, len(cj.Spec.JobTemplate.Labels))
	for key, value := range cj.Spec.JobTemplate.Labels {
		labels[key] = value
	}
	return &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:            prefix + "-manual-" + rand.String(5),
			Namespace:       cj.Namespace,
			Labels:          labels,
			Annotations:     annotations,
			OwnerReferences: []metav1.OwnerReference{*metav1.NewControllerRef(cj, batchv1.SchemeGroupVersion.WithKind("CronJob"))},
		},
		Spec: *cj.Spec.JobTemplate.Spec.DeepCopy(),
	}
}

func (c *CronJobResourcer) executeSuspend(
	ctx context.Context,
	client *clients.ClientSet,
	input resource.ActionRequest,
	suspend bool,
	telemetry *nativeActionTelemetry,
) (resource.Value, error) {
	namespace, scopeErr := nativeRequestNamespace(input.Reference.Address.Scope)
	if scopeErr != nil {
		return resource.Value{}, scopeErr
	}
	verb, done := "suspend", "suspended"
	if !suspend {
		verb, done = "resume", "resumed"
	}
	telemetry.stage, telemetry.operation = "patching", "patch_cronjob"
	writeCtx, attempt := trackKubeWrite(ctx, client.KubeClient.BatchV1().RESTClient())
	_, err := client.KubeClient.BatchV1().CronJobs(namespace).Patch(
		writeCtx, input.Reference.Address.ID, k8stypes.StrategicMergePatchType,
		suspendPatch(input, suspend).write(), metav1.PatchOptions{},
	)
	if err != nil {
		return resource.Value{}, pinnedWriteError(input, attempt, fmt.Errorf("failed to %s cronjob %s: %w", verb, input.Reference.Address.ID, err), unconfirmedWriteMessage)
	}
	return resource.ValueFromNative(map[string]interface{}{
		"success": true,
		"message": fmt.Sprintf("CronJob %s %s", input.Reference.Address.ID, done),
	})
}
