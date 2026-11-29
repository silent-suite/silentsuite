package io.silentsuite.sync.ui.webapp

import android.os.Bundle
import io.silentsuite.sync.ui.BaseActivity

/** Opens a private, generation-bound offer from a system notification. */
class WebCalendarChoiceActivity : BaseActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WebCalendarNotice.show(this)
    }
}
