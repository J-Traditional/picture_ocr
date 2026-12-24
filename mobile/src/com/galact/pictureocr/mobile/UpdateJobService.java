package com.galact.pictureocr.mobile;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** 后台定期检查飞牛上的版本清单，发现新版本时发送通知。 */
public class UpdateJobService extends JobService {
    @Override
    public boolean onStartJob(JobParameters params) {
        new Thread(() -> {
            try {
                UpdateChecker.checkInBackground(getApplicationContext());
            } finally {
                jobFinished(params, false);
            }
        }, "picture-ocr-update-job").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
