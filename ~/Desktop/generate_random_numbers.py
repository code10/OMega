import os
import random
from openpyxl import Workbook

# Get the desktop path (relative to current workspace)
desktop_path = os.path.expanduser("~/Desktop")

# Create a new workbook and save it as Excel file
wb = Workbook()
ws = wb.active

# Generate 100 random numbers between 1 and 1000
for i in range(100):
    ws.cell(row=i + 1, column=2).value = random.randint(1, 1000)

# Save the workbook as Excel file on desktop
wb.save(os.path.join(desktop_path, "random_numbers.xlsx"))
print(f"Excel file saved to: {os.path.join(desktop_path, 'random_numbers.xlsx')}")